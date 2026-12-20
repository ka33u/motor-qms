"""Generate staged synthetic loads in acceptance_ops' disposable PostgreSQL cluster only."""

import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Lock

import psycopg

CHUNK = 1_000
DB = "quality_test_ops"


def _prepare(conn, env, first):
    db, host, folder, demo = conn.execute(
        """SELECT current_database(),inet_server_addr(),current_setting('data_directory'),
                  EXISTS(SELECT FROM settings WHERE key='demo' AND value='1')"""
    ).fetchone()
    if db != DB or host is not None or Path(folder).resolve() != Path(env["PGDATA"]).resolve() or not demo:
        raise RuntimeError("仅允许临时套接字上的独立演示测试库")
    conn.execute("SET TIME ZONE 'Asia/Shanghai'")
    conn.execute("SET jit = off")
    conn.execute(
        """CREATE TEMP TABLE load_users AS
           SELECT i.id inspector,a.id assembler,s.id supervisor
           FROM users i,users a,users s
           WHERE i.username='inspector' AND a.username='assembler' AND s.username='supervisor'"""
    )
    if first == 1:
        # Separate retired historical templates keep the live demo import matcher unchanged.
        conn.execute(
            """INSERT INTO templates(name,kind,drawing,revision,process,effective,items,status)
               SELECT '模拟历史'||name,kind,'LOAD-D-'||k,'A',step,t.effective,
                      jsonb_build_array((items->0)||jsonb_build_object('precision',digits)),'已停用'
               FROM templates t JOIN (VALUES
                   ('M','R_UV','出厂试验',4),('S','DIA_DE','精加工',3),('B','ID','来料检验',3)
               ) v(k,item,step,digits) ON t.items->0->>'code'=v.item
               WHERE t.version=1 AND t.status='已发布'"""
        )
    conn.execute(
        """CREATE TEMP TABLE load_rules AS
           SELECT right(t.drawing,1) k,t.id,t.name,t.drawing,t.process,t.items->0 criterion,
                  to_jsonb(t)||'{"status":"已发布"}'::jsonb snapshot
           FROM templates t WHERE t.drawing IN ('LOAD-D-M','LOAD-D-S','LOAD-D-B')
              AND t.name LIKE '模拟历史%' AND t.status='已停用'"""
    )
    if conn.execute("SELECT count(*) FROM load_users,load_rules").fetchone()[0] != 3:
        raise RuntimeError("未找到完整模拟账号和历史检验项目")
    conn.execute("ANALYZE load_rules")
    conn.execute("ANALYZE load_users")


def _chunk(conn, first, last):
    # Allocate each object ID once. No offset assumptions about the demo's serial sequences.
    conn.execute(
        """CREATE TEMP TABLE load_lots ON COMMIT DROP AS
           SELECT b,nextval('objects_id_seq')::int bearing,'LOAD-WO-'||b wo,
                  now()-mod((b-1)*697,1825)*interval '1 day'
                       -mod((b-1)*157,1440)*interval '1 minute' stamp
           FROM generate_series(%s::int,%s::int) b""",
        ((first - 1) // 10 + 1, last // 10),
    )
    conn.execute(
        """CREATE TEMP TABLE load_motors ON COMMIT DROP AS
           SELECT l.*,10*(b-1)+j n,nextval('objects_id_seq')::int motor,
                  nextval('objects_id_seq')::int shaft
           FROM load_lots l CROSS JOIN generate_series(1,10) j"""
    )
    conn.execute(
        """INSERT INTO objects(id,code,serial_no,kind,model,work_order,drawing,revision,
                               supplier,supplier_batch,is_batch,source,created_at)
           SELECT bearing,'LOAD-B-'||b,'','轴承','YE3-250M-4',wo,'LOAD-D-B','A',
                  '模拟供应商'||(1+mod(b-1,20)),'LOAD-LOT-'||b,true,'性能样本',stamp-interval '2 hours'
           FROM load_lots
           UNION ALL
           SELECT motor,'LOAD-M-'||n,'LOAD-F-'||n,'整机','YE3-250M-4',wo,'LOAD-D-M','A',
                  '','',false,'性能样本',stamp-interval '2 hours' FROM load_motors
           UNION ALL
           SELECT shaft,'LOAD-S-'||n,'','转轴','YE3-250M-4',wo,'LOAD-D-S','A',
                  '','',false,'性能样本',stamp-interval '2 hours' FROM load_motors"""
    )
    conn.execute(
        """INSERT INTO issues(work_order,part_id,issued_at,source)
           SELECT wo,bearing,stamp-interval '45 minutes','性能样本' FROM load_lots"""
    )
    conn.execute(
        """INSERT INTO assemblies(motor_id,part_id,position,installed_at,installed_by,note)
           SELECT motor,part,pos,stamp-interval '40 minutes',assembler,'性能样本'
           FROM load_motors CROSS JOIN load_users
           CROSS JOIN LATERAL (VALUES(shaft,'转轴'),(bearing,'驱动端')) v(part,pos)"""
    )
    conn.execute(
        """CREATE TEMP TABLE load_docs ON COMMIT DROP AS
           SELECT nextval('inspections_id_seq')::int id,n,b,wo,j,
                  CASE WHEN j<=5 THEN motor WHEN j<=9 THEN shaft ELSE bearing END object_id,
                  CASE WHEN j<=5 THEN 'M' WHEN j<=9 THEN 'S' ELSE 'B' END k,
                  stamp-(CASE WHEN j<=5 THEN j ELSE j+50 END)*interval '1 minute' measured
           FROM load_motors CROSS JOIN generate_series(1,10) j"""
    )
    conn.execute("ANALYZE load_docs")
    conn.execute(
        """INSERT INTO inspections(id,no,object_id,template_id,template_name,snapshot,drawing,
                                   revision,process,device,inspected_at,inspector_id,created_at,updated_at)
           SELECT d.id,'LOAD-JY-'||n||'-'||j,object_id,t.id,t.name,t.snapshot,t.drawing,
                  'A',t.process,'LOAD-E-'||(1+mod(n-1,20)),measured,inspector,measured,measured
           FROM load_docs d JOIN load_rules t USING(k) CROSS JOIN load_users"""
    )
    conn.execute(
        """INSERT INTO inspection_items(inspection_id,item_code,item_name,criteria)
           SELECT d.id,criterion->>'code',criterion->>'name',criterion
           FROM load_docs d JOIN load_rules t USING(k)"""
    )
    # Group all 20 points of a sheet together. Only the current chunk has queued FK checks.
    readings = conn.execute(
        """INSERT INTO readings(inspection_id,item_code,sample,point,condition,raw,value,unit,
                                instrument,measured_by,measured_at,result,reason)
           SELECT id,item,'1','P'||lpad(p::text,2,'0'),'常温',v::text,v,unit,
                  'LOAD-I-'||(1+mod(b-1,20)),inspector,measured,'待判定','未配置数值判据'
           FROM (
               SELECT d.id,d.b,d.measured,p,t.criterion->>'code' item,t.criterion->>'unit' unit,
                      CASE WHEN k='M' THEN 0.1001+mod(37*(n-1)+20*(j-1)+p-1,1000)*0.0001
                           WHEN k='S' THEN 69.951+mod(17*(n-1)+20*(j-6)+p-1,100)*0.001
                           ELSE 49.951+mod(19*(n-1)+p-1,100)*0.001 END v
               FROM load_docs d JOIN load_rules t USING(k)
               CROSS JOIN generate_series(1,20) p ORDER BY d.id,p
           ) points CROSS JOIN load_users"""
    ).rowcount
    if readings != (last - first + 1) * 200:
        raise RuntimeError(f"模拟读数数量异常 {readings}")
    _incidents(conn)


def _incidents(conn):
    conn.execute(
        """WITH saved AS (
             INSERT INTO incidents(no,title,description,category,severity,occurred_at,location,
                    quantity,work_order,object_id,inspection_id,reporter_id,assignee_id,status,
                    resolution,version,created_at,updated_at,closed_at)
             SELECT 'LOAD-YC-'||n,'模拟异常 · 试验记录 '||n,'模拟试验台信号波动','试验',
                    CASE WHEN mod(n-1,19)=0 THEN '紧急' WHEN mod(n-1,5)=0 THEN '严重' ELSE '一般' END,
                    measured,'模拟试验区',1,wo,object_id,id,inspector,
                    CASE WHEN ver>1 THEN assembler END,
                    (ARRAY['待处理','处理中','待复核','已关闭'])[ver],
                    CASE WHEN ver>=3 THEN '模拟复测完成' ELSE '' END,ver,measured,
                    measured+(ver-1)*interval '10 seconds',
                    CASE WHEN ver=4 THEN measured+interval '30 seconds' END
             FROM (SELECT d.*,least(4,1+mod(n-1,10)) ver FROM load_docs d WHERE j=1) x
             CROSS JOIN load_users
             RETURNING id,version,created_at
           )
           INSERT INTO incident_events(incident_id,version,actor_id,action,note,from_status,
                                       to_status,assignee_id,created_at)
           SELECT id,v,CASE WHEN v=1 THEN inspector WHEN v=4 THEN supervisor ELSE assembler END,
                  action,note,prev,next_state,CASE WHEN v>1 THEN assembler END,
                  created_at+(v-1)*interval '10 seconds'
           FROM saved CROSS JOIN load_users JOIN (VALUES
               (1,'提交异常','','','待处理'),(2,'认领异常','','待处理','处理中'),
               (3,'提交处理结果','模拟复测完成','处理中','待复核'),
               (4,'复核关闭','模拟复核完成','待复核','已关闭')
           ) e(v,action,note,prev,next_state) ON v<=version"""
    )


def generate(env: dict, first: int, last: int, workers: int = 1):
    """Append inclusive ranges of whole ten-motor lots, committing at most 200,000 readings at once."""
    if not (1 <= first <= last <= 150_000 and first % 10 == 1 and last % 10 == 0):
        raise ValueError("每阶段必须包含完整批次，序号 1 至 150000")
    if (
        env.get("QMS_DB") != DB
        or not Path(env["PGHOST"]).is_absolute()
        or Path(env["PGHOST"]) / "db" != Path(env["PGDATA"])
    ):
        raise RuntimeError("仅允许 acceptance_ops.database 的临时隔离集群")
    if not 1 <= workers <= 6:
        raise ValueError("并发连接数应为 1 至 6")
    started = time.perf_counter()
    lock = Lock()
    completed = first - 1
    workers = min(workers, (last - first) // CHUNK + 1)
    params = {"host": env["PGHOST"], "port": env["PGPORT"], "dbname": DB, "autocommit": True}

    def load(conn, offset):
        nonlocal completed
        for start in range(first + offset * CHUNK, last + 1, CHUNK * workers):
            end = min(start + CHUNK - 1, last)
            with conn.transaction():
                _chunk(conn, start, end)
            with lock:
                completed += end - start + 1
                print(
                    f"LOAD {start}–{end} · 累计 {completed:,} 台 / {completed * 10:,} 单 / "
                    f"{completed * 200:,} 读数 / {completed:,} 异常 · 阶段用时 {time.perf_counter() - started:.1f}s",
                    flush=True,
                )

    def extra(offset):
        with psycopg.connect(**params) as worker:
            with worker.transaction():
                _prepare(worker, env, first + offset * CHUNK)
            load(worker, offset)

    with psycopg.connect(**params) as conn:
        with conn.transaction():
            _prepare(conn, env, first)
        if workers == 1:
            load(conn, 0)
        else:
            with ThreadPoolExecutor(max_workers=workers - 1) as pool:
                jobs = [pool.submit(extra, offset) for offset in range(1, workers)]
                load(conn, 0)
                for job in jobs:
                    job.result()
        conn.execute(
            "ANALYZE objects,issues,assemblies,inspections,inspection_items,readings,incidents,incident_events"
        )
