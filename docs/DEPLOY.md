# 部署指南

## 重新启动 Mac 试用实例

以下命令从克隆后的项目根目录执行。新机器请先按下一节安装依赖。工作区本地服务只监听 127.0.0.1，地址为 <http://127.0.0.1:8820>。该地址在其他电脑或手机上指的是其自身，跨设备访问需另行部署内网 HTTPS。

重启电脑后，双击项目中的「启动试用.command」，或者执行下列命令并保持终端窗口开启。日志中的 Uvicorn running 表示可访问。用 Ctrl+C 停止前台应用。需要停数据库时，先退出所有本项目服务，再执行 `bash scripts/database.sh stop`。仅操作本项目的 Unix 套接字集群。

```bash
npm start
```

演示脚本随机生成的试用口令位于 `.local/trial.env`，文件只允许当前用户读取。试用角色共用这个临时密码。不得在正式环境复用或随源码复制。分享试用权限前应分配独立账号和范围。

## 新 Mac 开发环境

准备 Python 3.14、PostgreSQL 16 服务端及客户端、Node 24 或 25、npm、Chrome。将 PostgreSQL 的 bin 目录放入 PATH。建议不含单引号的短目录，避免 Unix 套接字路径过长。不要把另一份机器的 .local 或 .venv 直接拷入。

```bash
python3.14 -m venv .venv
.venv/bin/python -m pip install -r requirements.lock
npm ci --no-audit --no-fund
npm run build
bash scripts/database.sh start
.venv/bin/alembic upgrade head
```

- **空白实例**　执行 `.venv/bin/python -m server.manage admin`，交互输入管理员初始密码，再 `npm start`。也可通过 ADMIN_PASSWORD 环境变量传入已保管的随机口令。首次登录后分配人员、导入对象并发布质量人员确认的检验模板。
- **演示实例**　单独在新的空库使用 `bash scripts/trial.sh`，由脚本生成初始口令、初始化六个角色、九个对象、三套无真实限值的模板及样例数据。不会覆盖已有用户或业务对象的非演示库。
- **热更新**　另开终端运行 `npm run dev`。Vite 只监听本机，转发 /api 到 8820。后端或正式 dist 更新后重新执行构建与启动。健康检查为 `curl -fsS http://127.0.0.1:8820/api/health`。

## Linux 内网部署

准备 Docker、Compose、内网 DNS、可信 TLS 证书和受控存储。项目不自动发布到内网或公网。使用独立的 Linux 目录及专属服务账号，正式部署不要复制本机试用库、使用过的密码和 .local。数据库和应用分别使用独立命名卷。PostgreSQL 没有外部端口。建议先在内网预发布环境复验，再接入人工确认的 ERP 导出文件。

1. 参考 `.env.example` 在全新部署目录建立权限为 600 的 .env。将 POSTGRES_PASSWORD 设为 `openssl rand -hex 32` 生成的随机十六进制口令，避免 URL 特殊字符。QMS_PORT 设为 8820。通过 HTTPS 访问时设置 COOKIE_SECURE=1。请勿将 .env 加入版本库。已初始化的 PostgreSQL 卷不通过更改 .env 自动修改数据库口令。
2. 在能连接软件仓库的构建机执行下面的命令。本机 Docker 使用独立的 `docker-compose` 可执行文件，Linux Compose 插件用 `docker compose`。如 Docker Hub 不可达，可在 .env 中设 `IMAGE_PREFIX=public.ecr.aws/docker/library/`。
3. 使用宿主机的反向代理，把工厂内网域名转发至本机 8820。参考 [Caddyfile](Caddyfile)，替换示例域名并由运维配置厂内受信证书。示例 `tls internal` 要在获准的终端安装对应内部 CA 信任链。只在工厂授权网络允许 HTTPS，禁止映射到公网。代理须保留 Host，请将请求体限制设得略高于附件上限。
4. 在已授权内网终端登录，验证当前工单、扫码、拍照、授权下载和复核。按 [备份与恢复](OPERATIONS.md) 完成首次备份和恢复抽查。

```bash
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps
docker compose exec app python -m server.manage admin
curl -fsS http://127.0.0.1:8820/api/health
```

服务保持单进程以便预览令牌在同一服务内确认。重启后需要重新预览。导出使用进程内后台任务，重启后未完成的导出会标记失败。请在明细查询的导出记录中恢复筛选，核对后重新发起。后台 CSV 在数据卷的 exports 子目录，管理员应定期清理过期临时导出并限制卷的访问权限。不要删除 files 目录中的原件。

## 在本地构建静态页面和 Linux 依赖

适合容器内 npm 或 PyPI 不稳定的环境。构建端需有项目依赖、Python 3.14。按部署 CPU 选择 arm64 或 amd64。使用 Compose 的 APP_DOCKERFILE 参数选择预构建模式，本次在 Linux ARM64 虚拟机中实际验证了该方法。Dockerfile.prebuilt 镜像内无 pg_dump，备份与恢复请使用单独的受控运维环境并挂载对应文件卷。

```bash
npm run build
bash scripts/wheels.sh arm64
APP_DOCKERFILE=Dockerfile.prebuilt docker compose up -d --build --wait
```

第二步需要首次下载依赖，之后可复用缓存。要在离线目标上构建，还需提前导入所选的 Python 和 PostgreSQL 基础镜像。构建上下文仅白名单放入前端构建物、依赖包和项目源码，排除数据库、真实原件、会话及口令。

## 存储与迁移

- 本机默认 PGDATA 在 `.local/pg`，私有套接字在 `.local/run`，端口标识 55486。默认库 quality。远程独立数据库可设 `DATABASE_URL=postgresql+psycopg://用户名:口令@数据库主机:5432/专用库名`。仅可连接本系统的专属库。
- 原件使用 `DATA_DIR/files`。本机为 `.local/data/files`，容器为 `/data/files`。配置 NAS 时将已挂载的专用目录绑定到 /data，确保应用 UID 10001 有读写权限。保持原件卷和数据库成对恢复。S3 仅保留 BlobStore 接口，当前使用文件卷。
- 上传默认不超过 25 MB，归档 20 MB，结构化导入 10 MB，取配置和业务两者中较小值。TRIAL_TEXT_EXTENSIONS 以逗号列出允许的文本试验原件扩展名，例如 .dat。文件仅经授权接口返回。上传校验不代替工厂文件安全扫描。
- 变更前先备份。执行 `alembic upgrade head` 依次应用至 007。004 新增账户字段及会话和导出索引，005 建立手工建单防重表，006 为附件关联增加可选的请求标识，007 新增每日异常、处理事件与原件关联。异常原件沿用原有受控文件卷和备份命令。部署新版先执行 npm run build，停止旧应用后再升级迁移并启动服务。迁移为前向操作，回退请恢复新库与独立文件卷，核对后再切换。不要在已有数据的实例运行删除卷或清空操作。
