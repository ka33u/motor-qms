from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from .core import execute, one
from .files import link_file, store_file
from .inspection import change_sheet, create_inspection, seed_templates
from .manage import ROLES, add_user


def seed(db, password):
    if one(db, "select 1 from settings where key='demo'"):
        return
    if one(db, "select 1 from users") or one(db, "select 1 from objects"):
        raise RuntimeError("演示仅允许初始化空库")
    users = {r: add_user(db, r, n, r, password) for r, n in ROLES.items()}
    execute(db, "insert into settings values('demo','1')")
    seed_templates(db)
    now = datetime.now(ZoneInfo("Asia/Shanghai"))
    ids = {}
    for code in ["M-001", "M-002", "M-003", "M-004", "S-001", "S-002", "S-003", "B-1208", "B-1211"]:
        kind = {"M": "整机", "S": "转轴", "B": "轴承"}[code[0]]
        b = kind == "轴承"
        s = kind == "转轴"
        shipped = code in ("M-001", "M-002")
        ids[code] = one(
            db,
            """INSERT INTO objects(code,kind,model,work_order,material,drawing,revision,is_batch,
          supplier,supplier_batch,receipt,brand,spec,customer,shipped_at,serial_no,source)
          VALUES(:code,:k,'YE3-250M-4',:wo,:m,:d,:r,:b,:supplier,:sb,:receipt,:brand,:spec,:customer,:ship,:sn,'模拟 ERP') RETURNING id""",
            code=code,
            k=kind,
            wo="WO-087" if code == "M-004" else "WO-086",
            m="BR-6314" if b else "Z-055" if s else "MOTOR-055",
            d="Z-055" if s else "",
            r="A" if s else "",
            b=b,
            supplier="华东轴承（模拟）" if b else "",
            sb="LOT" + code[2:] if b else "",
            receipt="RK-" + code[2:] + "-01" if b else "",
            brand="示例牌" if b else "",
            spec="6314" if b else "55 kW" if not s else "",
            customer=("海州设备" if code == "M-001" else "滨江泵业") if shipped else "",
            ship=now - timedelta(days=4) if shipped else None,
            sn="F-55-" + code[-3:] if shipped else "",
        )["id"]
    for k, c, n in [
        ("机型", "YE3-250M-4", "55 kW 三相异步电机"),
        ("物料", "BR-6314", "轴承 6314"),
        ("图纸版次", "Z-055 / A", "转轴"),
        ("工单", "WO-086", "55 kW 试点批次"),
        ("量具", "G-012", "外径千分尺"),
        ("供应商", "SUP-01", "华东轴承"),
        ("客户", "C-01", "海州设备"),
    ]:
        execute(db, "insert into catalog(kind,code,name,source) values(:k,:c,:n,'模拟 ERP')", k=k, c=c, n=n)
    for b in ("B-1208", "B-1211"):
        execute(
            db,
            "insert into issues values('WO-086',:p,:t,'模拟 ERP 领料单')",
            p=ids[b],
            t=now - timedelta(days=10),
        )
    for m, p, pos, days, removed in [
        ("M-001", "S-001", "转轴", 7, False),
        ("M-001", "B-1208", "驱动端", 7, False),
        ("M-001", "B-1211", "非驱动端", 7, False),
        ("M-002", "B-1208", "驱动端", 7, True),
        ("M-002", "B-1211", "驱动端", 2, False),
        ("M-002", "S-002", "转轴", 7, False),
    ]:
        aid = users["assembler"]["id"]
        execute(
            db,
            """insert into assemblies(motor_id,part_id,position,installed_at,installed_by,removed_at,removed_by,removal_reason)
            values(:m,:p,:pos,:t,:uid,:e,:rid,:reason)""",
            m=ids[m],
            p=ids[p],
            pos=pos,
            t=now - timedelta(days=days),
            uid=aid,
            e=now - timedelta(days=2) if removed else None,
            rid=aid if removed else None,
            reason="售后更换（模拟）" if removed else "",
        )
    for i, (code, item, value, unit, age) in enumerate(
        [
            ("B-1208", "ID", "70.001", "mm", 9),
            ("S-001", "DIA_DE", "70.005", "mm", 8),
            ("M-001", "R_UV", "0.126", "Ω", 5),
            ("M-002", "HV", "不合格", "", 5),
            ("B-1211", "ID", "70.000", "mm", 3),
            ("S-002", "RUNOUT", "0.012", "mm", 1),
            ("S-003", "DIA_DE", "69.998", "mm", 0),
        ]
    ):
        u = users["inspector"] if i != 6 else users["admin"]
        readings = [
            dict(
                item_code=item,
                raw=value,
                unit=unit,
                instrument="G-012" if unit == "mm" else "T-02",
                sample="1",
            )
        ]
        if item == "HV":
            readings.append(dict(item_code="R_UV", raw="0.132", unit="Ω", sample="1"))
        doc = create_inspection(
            db,
            u,
            dict(
                code=code,
                process="精磨" if code[0] == "S" else "",
                readings=readings,
                inspected_at=now - timedelta(days=age),
            ),
        )
        if i < 5:
            fid = store_file(
                db,
                u,
                code + "-原始读数.csv",
                ("对象,项目,读数,单位\n" + code + "," + item + "," + value + "," + unit + "\n").encode(
                    "utf-8-sig"
                ),
            )
            link_file(db, fid, doc["id"])
            change_sheet(doc["id"], "submit", {}, db, u)
            if i < 3:
                change_sheet(
                    doc["id"], "approve", {"reason": "演示复核，未设限值、不放行"}, db, users["supervisor"]
                )
    doc = create_inspection(
        db,
        u,
        dict(
            code="M-003", archive=True, inspected_at=now, details={"类型": "历史报告", "来源": "模拟档案室"}
        ),
    )
    link_file(db, store_file(db, u, "历史报告.txt", "模拟原始档案，待补录。".encode()), doc["id"])
