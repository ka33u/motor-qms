"""Generate synthetic motor trees with NUMERIC measurements, never attachment payloads."""

import argparse
from uuid import uuid4

from server.core import Session, engine, execute, one


def generate(count, readings=20, prefix=None):
    if not engine.url.database.startswith("quality_test"):
        raise SystemExit("仅允许 quality_test 前缀的独立测试库")
    if not (1 <= count <= 1_500_000 and 1 <= readings <= 1000):
        raise SystemExit("请核对样本规模")
    prefix = prefix or ("PERF" + uuid4().hex[:10])
    with Session.begin() as db:
        if not one(db, "SELECT 1 FROM settings WHERE key='demo'"):
            raise SystemExit("仅允许初始化过模拟数据的测试库")
        template = one(
            db,
            """SELECT id FROM templates WHERE name='整机出厂试验' AND version=1
                           AND items->0->>'code'='R_UV' ORDER BY id LIMIT 1""",
        )
        if not template:
            raise SystemExit("缺少整机模拟模板")
    for start in range(1, count + 1, 2000):
        params = dict(
            first=start, last=min(start + 1999, count), prefix=prefix, readings=readings, tid=template["id"]
        )
        with Session.begin() as db:
            # One lot shared by ten motors. No real limits or release decisions.
            execute(
                db,
                """INSERT INTO objects(code,kind,work_order,model,source,is_batch,supplier_batch)
                  SELECT :prefix||'-B-'||n,'轴承',:prefix||'-WO-'||n,'YE3-250M-4',
                         '性能样本',true,:prefix||'-LOT-'||n
                  FROM generate_series((:first-1)/10+1,(:last-1)/10+1) n""",
                **params,
            )
            execute(
                db,
                """INSERT INTO objects(code,kind,work_order,model,source,serial_no)
                  SELECT :prefix||suffix||n,kind,:prefix||'-WO-'||((n-1)/10+1),'YE3-250M-4',
                         '性能样本',CASE WHEN kind='整机' THEN :prefix||'-F-'||n ELSE '' END
                  FROM generate_series(CAST(:first AS int),CAST(:last AS int)) n
                  CROSS JOIN (VALUES('-M-','整机'),('-S-','转轴')) k(suffix,kind)""",
                **params,
            )
            execute(
                db,
                """INSERT INTO assemblies(motor_id,part_id,position,installed_at,installed_by,note)
                  SELECT m.id,p.id,CASE WHEN p.is_batch THEN '驱动端' ELSE '转轴' END,
                         now() - interval '1 day',u.id,'性能样本'
                  FROM generate_series(CAST(:first AS int),CAST(:last AS int)) n
                  JOIN objects m ON m.code=:prefix||'-M-'||n
                  JOIN objects p ON p.code IN (:prefix||'-S-'||n,:prefix||'-B-'||((n-1)/10+1))
                  JOIN users u ON u.username='assembler'""",
                **params,
            )
            execute(
                db,
                """WITH docs AS (
                  INSERT INTO inspections(object_id,template_id,template_name,snapshot,inspector_id,
                       device,details,result,inspected_at)
                  SELECT o.id,t.id,t.name,to_jsonb(t),u.id,'PERF-01',
                         jsonb_build_object('模拟',true),'待判定',now()-interval '1 hour'
                  FROM generate_series(CAST(:first AS int),CAST(:last AS int)) n
                  JOIN objects o ON o.code=:prefix||'-M-'||n
                  JOIN templates t ON t.id=:tid JOIN users u ON u.username='inspector'
                  RETURNING id, snapshot
                ) INSERT INTO inspection_items(inspection_id,item_code,item_name,criteria)
                   SELECT id,v->>'code',v->>'name',v FROM docs
                   CROSS JOIN LATERAL jsonb_array_elements(snapshot->'items') v""",
                **params,
            )
            execute(
                db,
                """INSERT INTO readings(inspection_id,item_code,raw,value,unit,sample,point,
                   condition,measured_by,measured_at,result,reason)
                 SELECT i.id,'R_UV',CAST(0.1+r*0.0001 AS text),0.1+r*0.0001,'Ω','1',
                        '模拟点'||r,'模拟工况',i.inspector_id,i.inspected_at,'待判定','未配置数值判据'
                 FROM generate_series(CAST(:first AS int),CAST(:last AS int)) n
                 JOIN objects o ON o.code=:prefix||'-M-'||n
                 JOIN inspections i ON i.object_id=o.id
                 CROSS JOIN generate_series(1,CAST(:readings AS int)) r""",
                **params,
            )
    print(
        f"样本 {prefix}，整机 {count}，转轴 {count}，轴承批次 {(count + 9) // 10}，"
        f"单据 {count}，读数 {count * readings}，无原件，示例 {prefix}-M-1 和 {prefix}-B-1"
    )
    return prefix


if __name__ == "__main__":
    p = argparse.ArgumentParser(description="分批生成独立性能样本，默认 200 台电机")
    p.add_argument("--count", type=int, default=200)
    p.add_argument("--readings", type=int, default=20)
    generate(**vars(p.parse_args()))
