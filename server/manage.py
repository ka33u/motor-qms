import getpass
import os
import sys

from .core import Session, hasher, one

ROLES = {
    "admin": "系统管理员",
    "inspector": "陈工",
    "supervisor": "周主管",
    "assembler": "李师傅",
    "engineer": "技术员",
    "service": "售后员",
}


def add_user(db, username, name, role, password, scope=""):
    if not 10 <= len(password) <= 256 or not password.strip():
        raise ValueError("密码须为 10 至 256 位且不能全为空格")
    if not username or len(username) > 80:
        raise ValueError("账号须为 1 至 80 位")
    return one(
        db,
        """INSERT INTO users(username,name,role,password_hash,scope) VALUES(:u,:n,:r,:p,:s)
        RETURNING id,name,role,username,scope""",
        u=username,
        n=name,
        r=role,
        p=hasher.hash(password),
        s=scope,
    )


def main():
    with Session.begin() as db:
        if sys.argv[1] == "admin":
            add_user(
                db,
                sys.argv[2] if len(sys.argv) > 2 else "admin",
                "系统管理员",
                "admin",
                os.getenv("ADMIN_PASSWORD") or getpass.getpass("输入管理员初始密码（至少10位） "),
            )
        elif sys.argv[1] == "demo":
            from .demo import seed

            seed(db, os.environ["DEMO_PASSWORD"])
        else:
            raise SystemExit("用法 python -m server.manage admin [用户名] | demo")


if __name__ == "__main__":
    main()
