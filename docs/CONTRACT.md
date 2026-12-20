# 数据字典与接口

PostgreSQL 为业务事实源。主键和外键保持稳定，编号用于显示与检索。原表、照片和报告保存在受控文件卷。字段定义、约束和索引见 [基础表](../server/base.sql)、[检验表](../server/inspection.sql)、[导入表](../server/imports.sql) 和 [关联表迁移](../migrations/versions/002_inspection.py)。

| 表 | 关键列及含义 | 关系与约束 |
| --- | --- | --- |
| objects | code 内部码、serial_no 出厂号、kind 类别、is_batch 批次标记、material 物料、model 型号、drawing / revision 图号版次、work_order 工单 | code 唯一，非空出厂号唯一，建档与补号事务检查跨字段冲突。对象不因补号换 ID |
| objects 来料与发运字段 | brand、spec、supplier、supplier_batch、receipt、customer、shipped_at、source | 内部批号使用 code，同一供方批号允许分收货行分别建档。客户与发运时间按角色脱敏 |
| catalog | kind 字典类别、code 编号、name 名称、note 说明、source 来源 | 类别与编号联合唯一。ERP 主数据表格导入后仅供引用，量具与主数据编号可检索 |
| issues | work_order、part_id、issued_at、source | 工单和零件唯一。只表示可能涉及 |
| assemblies | motor_id、part_id、position、installed_at、removed_at、installed_by、removed_by、removal_reason | 两端指向 objects。按装入时刻包含、拆出时刻不包含查询。活跃位置部分唯一索引，事务锁定整机和换入件，单件不可重复占用 |
| templates | family 版本族、version 版号、kind、material、drawing、revision、process、effective、status、items | 族和版号唯一。项目配置包含类型、单位、精度、边界、测点、必检、重复及附件标记 |
| inspections | no 单号、object_id、template_id、snapshot、inspected_at、device、details、inspector_id、reviewer_id、reason、review_reason | 建单冻结版本及项目，保留当时图纸、工序。parent_id 指向上次检验，root_id 指向初检。details 存扩展业务字段 |
| inspection_creation | inspector_id、client_request_id、request_sha256、inspection_id | 检验员及请求 UUID 唯一对应一张手工检验单，重试须核对请求内容和当前授权 |
| inspection_items | inspection_id、item_code、item_name、criteria | 每单每项目一行，联合主键，保留判据 |
| list_totals | bucket、inspections、readings | 008 迁移新增的分页总数。初始值和有符号增量分行存放，各列求和为精确值。仅用于全工单且无筛选的列表，业务事实以检验单和读数为准 |
| readings | inspection_id、item_code、sample、point、condition、raw、unit、value、converted、basis、instrument、measured_by、measured_at、result、reason | 多次读数独立编号，关联单据项目。value 与 converted 用 NUMERIC，API 读回精确字符串，原始输入独立保存 |
| files | name、storage_key、size、sha256、mime、created_by、created_at | 每份原件独立随机键。files/前两位/完整键。多实例须共用同一受控卷 |
| file_links | file_id、inspection_id、upload_request_id | 多对多。预览、缩略图与下载逐次验证所有关联工单，未完整授权时不显示共享原件 |
| imports | batch_no、file_id、parser_version、kind、archive_key、created_by | 保留导入人、源文件与解析版本。归档按对象、日期、类型、来源和内容防重 |
| import_rows | import_id、row_no、inspection_id、source、device_run、line_key、digest、duplicate | 保留原表行号。权威业务行以来源、设备流水和行标识唯一 |
| users、sessions | username、name、role、scope、active、must_change、last_login_at、account_version、password_hash、token、expires | Argon2 口令散列，数据库存随机会话令牌的摘要。12 小时有效期。改权限或停用其他人员时撤销其会话 |
| incidents | no、occurred_at、reporter_id、assignee_id、category、severity、status、version、work_order、object_id、inspection_id | 异常单。对象、检验单可空。同一用户的 client_request_id 唯一 |
| incident_events | incident_id、version、actor_id、action、note、from_status、to_status、assignee_id | 一次提交或操作生成一条处理记录，异常单与版本唯一 |
| incident_files | incident_id、file_id | 指向 files 受控原件，按工单范围授权 |
| audit_log | user_id、action、target、before_data、after_data、created_at | 记录变更前后值，密码不进入日志。受控角色可查询详情 |
| exports | created_by、scope、filters、state、total | 全匹配流式 CSV。目录 DATA_DIR/exports。仅创建人且权限、范围仍满足时可取回 |
| settings | key、value | demo 标记决定界面是否显示模拟数据 |
| alembic_version | version_num | 迁移 001 基础、002 检验与文件关联、003 导入、004 账号与导出索引、005 建单防重、006 手动上传防重、007 每日异常 |

## 状态与判定

- 单据状态依次为草稿、待复核、已审核。退回或更正后为已退回，再次编辑需填写原因，形成草稿后重提。已作废保留历史。「仅归档」在原单上补录后成为草稿。
- 结论分合格、不合格、待判定、待补录。放行状态分未放行、已放行、拒收。超差仍能提交，必检读数不足不可提交。未测、不适用、空值和数字零分别处理。文本或枚举描述不能单独推出合格。
- 数值型判定用 Python Decimal 对原始值与原单位限值比较。显示精度不参与舍入判定。换算值由录入人提供，必须附换算依据。样件判定以样件号和读数逐项查看，批次接收为主管独立决定，明确放行需有依据。
- 仅可选择已发布、类别相同且到生效日的模板。同族取最新匹配版，再按指定条件数排序。多族并列要求手选。停用后不改变旧单。项目标记要求附件时，提交前必须有单据级原件。系统不自动校验证书内容。
- 历史装配不被覆盖，驱动端、非驱动端和转轴为默认位置，也可录入自定义位置。出厂装配以主数据发运时刻为准。没有时刻或位置证据时显示缺口。时间线包含历史装配关联件检验，切换时点改变装配树。批次抽样不代表逐台实测。

## HTTP 接口

本机打开 [Swagger UI](http://127.0.0.1:8820/docs) 或 [OpenAPI JSON](http://127.0.0.1:8820/openapi.json)。Swagger UI 的默认静态资源依赖外网，业务页面使用本机打包资源。以下路径统一加 /api。登录以外的业务接口使用同站 HttpOnly 会话 Cookie。

| 操作 | 端点 |
| --- | --- |
| 登录与退出 | POST /login、POST /logout、GET /me、GET /health |
| 工作台 | GET /home |
| 每日异常 | GET 或 POST /incidents，POST /incidents/report，GET /incidents/summary、/incidents/export、/incidents/{id}、/incidents/{id}/assignees，POST /incidents/{id}/{action}。详见[流程与请求字段](INCIDENTS.md) |
| 资料 | GET /objects、/objects/by-code、/catalog、/issues；POST /objects、/objects/{id}/serial、/catalog、/issues |
| 模板 | GET /templates、/templates/match，POST /templates，PUT /templates/{id}，POST /templates/{id}/{copy、publish、disable} |
| 检验 | GET 或 POST /inspections，GET 或 PUT /inspections/{id}，POST /inspections/{id}/{submit、approve、return、correct、void} |
| 文件 | GET 或 POST /inspections/{id}/files，GET /files/{id}。preview=true 预览，thumb=true 图片缩略 |
| 导入 | GET /imports/examples/{1..4}、/imports、/imports/{id}，POST /imports/{preview、confirm、errors、archive}。上传字段 file，确认令牌 token |
| ERP | GET /erp/example，POST /erp/preview、/erp/confirm |
| 装配 | GET 或 POST /assemblies。拆换必须传当前绑定 current_id，阻止过期页面覆盖 |
| 追溯 | GET /trace?code=M-002&mode=factory。mode 取 current、factory、date，date 必带 at 时间 |
| 批次反查 | GET /trace/motors 和 /trace/motors/export。code 必填。按 evidence、q、start、end、order 查询，列表支持 page、size，导出使用全部匹配行 |
| 查询 | GET /readings。q、drawing、revision、model、process、supplier、batch、device、instrument、inspector、item、point、sample、condition、from、to、min、max、result、reading_result 可组合 |
| 导出 | GET /exports?page=1 按当前工单范围查看自己的记录，每页 10 条。POST /exports 使用查询条件 JSON，轮询 GET /exports/{id}，GET /exports/{id}/download 下载完整 CSV |
| 个人账户 | GET /account，POST /account/logout-others，POST /account/password 传 current_password、new_password |
| 账号和审计 | GET 或 POST /people，PUT /people/{id}，POST /people/{id}/password、/people/{id}/revoke，GET /audit |

时间字段按上海时间解释，跨时区调用应显式传偏移量。分页 page 从 1 开始。读数明细可用 size、sort、order。精确测量和边界值请发送十进制字符串，避免前端 JSON 数字精度损失。查询返回 items 和 total。无权操作时返回 403，失效会话返回 401，数据冲突返回 409，校验错误返回 422。


### 账号、上传和建单请求

- 手工上传附件的 multipart 表单除 file 外还可提供 upload_request_id。服务端取得该检验单的写锁后校验请求 UUID、上传人、文件名和内容摘要。同一次操作重传只返回原附件 ID，内容冲突返回 409。再次选择文件会生成新请求标识，同名不同内容可分别保存。已锁定单据禁止追加原件。

- GET /people 可按 role、active、q、page、order 查询。POST 创建时 must_change 控制首次改密，网页默认开启，旧版 API 不传时保持关闭。PUT 仅接受账号、姓名、角色、范围、启用状态与 account_version。密码重置独立提交 password 和 account_version。密码长度 10 至 256 个字符，保留首尾空格，不允许全为空格。
- must_change 为真时当前会话可读取 /me、改密或退出，业务访问返回 403。改密或重置使该账号已有会话失效。账号审核记录不含密码、密码散列或会话凭证。
- 手动 POST /inspections 可传 client_request_id。相同检验员、请求标识及内容重试返回最新授权单据，并带 replayed 标记。内容变化时返回 409，附可访问的原单标识。模板与检验单修改、提交请带读回的完整 updated_at 字符串，避免时间精度损失。旧版本返回 409，须重新读取并核对。

## HD/JL-ZL-02 部件空表

[字段映射和核对口径](HD02.md)。管理员或质量主管调用 GET /api/hd02/catalog 读取本机映射。未配置时返回 null。POST /api/hd02/preview 接收 multipart 文件字段 file，校验 .xls 空白原表，临时返回各工作表的候选项目与核对提示。这两项操作都不创建模板。保存与发布沿用既有接口。

模板项目、单据快照、inspection_items.criteria 增加四个可选字段。requirement 保存要求或规格，control_class 保存 A、B、C 或空，source_ref 保存原表位置，source_sha256 保存原始工作簿摘要。inspections.details 记录送货数量、检查水平、质量水平 A类、质量水平 B类、质量水平 C类。旧版缺少字段时按空值返回。原表字段沿用既有 JSONB 列。GET /api/readings 可组合 control_class、inspection_level 和 source_ref，导出使用同一条件。
