# 嘉立创EDA 自动化硬件设计 Agent — 器件选型数据源 与 制造/DFM 规则 调研

> 调研时间：2026-12-05（Asia/Shanghai）
> 实测环境：Windows + curl 8.21.0 (Schannel)，所有命令带 `--ssl-no-revoke`
> 结论标记：✅ 匿名可实测通过 / 🟡 需商务申请或登录态 / ❌ 不可用（记录失败原因）
> 未实测或无法确证的一律标 **未确认**。

---

## 0. 结论速览（先看这一节）

| 问题 | 结论 |
|---|---|
| 器件选型数据能否程序化获取 | **能，且可全匿名**。`easyeda.com/api/eda/product/list`（搜索/价格阶梯/库存/封装）+ `easyeda.com/api/products/{C码}/components`（符号/封装/参数/可贴片/MOQ）两条链路完全开放，无需 key、无限流迹象。 |
| 基础库/扩展库能否程序化区分 | **能，两套独立判据**：EasyEDA 侧 `dataStr.head.c_para["JLCPCB Part Class"]` = `"Basic Part"` / `"Extended Part"`；JLCPCB 侧 `componentLibraryType` = `"base"` / `"expand"`。 |
| 基础库有多大 | **仅 351 个器件**（全量翻页实测去重 = 351，`total` 也是 351）。扩展库 7,333,293 个。这是选型 Agent 必须知道的硬约束。 |
| 官方付费/契约接口 | LCSC 有正式 API（`ips.lcsc.com/rest/wmsc2agent/*`），**需邮件申请 key**（要营业执照），签名 `sha1`。无 key 实测返回 `code:424`。 |
| 3D 模型 | 能，匿名。OBJ + STEP 都能直接下（实测 3.8 MB / 9.8 MB）。 |
| DFM 规则可否程序化判定 | **能**。官方工艺能力页是可解析的 HTML 表格（中国站 129 行，JLCPCB 站 69 行），数值全部是结构化文本，可直接落成规则表。**但**：部分规则是条件式（按铜厚/层数/油墨颜色分支），需要规则引擎而非单一阈值。 |
| 制造文件模板 | BOM/CPL 列定义在官方页有明确表格（嘉立创 DFM 文档 + JLCPCB help）。Gerber X2 / Excellon(XNC) 有 Ucamco 正式规范 PDF。 |
| 下单/报价公开 API | **JLCPCB 无公开接口**（实测 404/405）。LCSC 有 `POST /rest/wmsc2agent/submit/order` 但属 partner 权限。嘉立创（中国）**未确认**有公开文档化接口。 |

---

## 1. 立创商城（LCSC）器件数据接口

### 1.1 ❌ `wmsc.lcsc.com` 网站内部 XHR —— 网关拒绝，不可用

商城网页前端调用的是 `wmsc.lcsc.com`，但该主机在本机对任意路径都返回业务层 404。

**请求样例（实测失败）**

```bash
curl -sS --ssl-no-revoke -m 30 \
  "https://wmsc.lcsc.com/wmsc/search/global?keyword=STM32F103C8T6" \
  -w "\nHTTP=%{http_code}\n"
```

| 项 | 内容 |
|---|---|
| URL | `https://wmsc.lcsc.com/wmsc/search/global` |
| 方法 | GET（POST + JSON body 同结果） |
| 鉴权 | 未确认（推测需网关注入的签名头，无法从公开渠道取得） |
| 实测结果 | **HTTP 200，但 body 为** `{"code":404,"msg":"The static resource is unavailable. Please refresh the page.","result":null,"ok":false}`（106 字节） |
| 附加实测 | `https://wmsc.lcsc.com/ftps/wm/search/global?keyword=...` → **HTTP 403**，CloudFront 拦截页（HTML 919 字节） |
| 附加实测 | `https://wmsc.lcsc.com/wmsc/search/product/detail?productCode=C8734` → 同上 200/`code:404` |
| 稳定性评估 | ❌ 不可依赖。返回码是 200 但业务码 404，最典型的「路径存在、签名/网关校验不过」形态。 |

> 注：`wmsc` 的 DNS 解析到 `d3iwsw45qwm8ae.cloudfront.net`，说明它是 CDN 前置，真正的校验在回源网关。

### 1.2 ❌ `www.lcsc.com/api/*` 与 `szlcsc.com/api/*`

| URL | 方法 | 实测结果 |
|---|---|---|
| `https://www.lcsc.com/api/global/additional/search?keyword=STM32F103C8T6&currentPage=1&pageSize=25` | GET | **302**（`-L` 跟随后返回 862 KB Nuxt SSR **HTML** 首页，不是 JSON） |
| `https://www.lcsc.com/api/products/search?keyword=...` | GET | **302** |
| `https://www.szlcsc.com/api/search/global?keyword=STM32F103C8T6` | GET | **HTTP 200**，body `{"code":403,"msg":"非法ACL-URL请求，禁止访问！","ok":false}`（69 字节） |
| `https://item.szlcsc.com/api/product/detail?productId=9243` | GET | 同上，`code:403`「非法ACL-URL请求」 |

稳定性评估：❌ 全部不可用。`szlcsc` 的 ACL 拦截说明中国站接口有服务端签名/白名单，非公开。

### 1.3 🟡 LCSC 官方 API（`ips.lcsc.com`）—— 唯一正式接口，需商务申请

这是 LCSC 对合作伙伴开放的正式 API，**文档公开、接口可达、但必须申请 key**。

**文档入口（公开）**
- `https://www.lcsc.com/docs/index.html` — 接入说明（含 key 申请流程、签名算法、错误码表）
- `https://www.lcsc.com/docs/openapi/index.html` — Redoc 渲染的 OpenAPI 规格（8 个服务）
- `https://www.lcsc.com/help-center/api` — FAQ

> 注意：`https://www.lcsc.com/docs/openapi/index.js`（901 KB）是 Redoc 前端 bundle，OpenAPI JSON 本身是运行时另行加载的，未在页面内内联；`swagger.json` / `openapi.json` / `index.json` 均 **404**，故 spec 文件无法直接下载。

**Base URL**：`https://ips.lcsc.com`

**已确认的端点（从 Redoc 渲染结果提取原文路径）**

| 分组 | 方法 | 路径 | 用途 |
|---|---|---|---|
| Products | GET | `/rest/wmsc2agent/category` | 全部分类（含子分类） |
| Products | GET | `/rest/wmsc2agent/brand` | 全部厂商 |
| Products | GET | `/rest/wmsc2agent/category/product/{category_id}` | 按分类取器件列表 |
| Products | GET | `/rest/wmsc2agent/product/info/{product_number}` | 单品详情 |
| Products | GET | `/rest/wmsc2agent/search/product` | 关键词搜索 |
| Orders | POST | `/rest/wmsc2agent/submit/order` | 下单 |
| Orders | GET | `/rest/wmsc2agent/select/order/page` | 查订单 |
| Shipment | POST | `/rest/wmsc2agent/get/shipment` | 查物流方式 |

**鉴权（官方文档原文）**

所有请求必须带 4 个参数：`key`、`nonce`（16 位随机串）、`timestamp`、`signature`。

```
signature = sha1("key=xxx&nonce=xxx&secret=xxxx&timestamp=xxx")
```

- `secret` **不得出现在请求参数中**
- `timestamp` 超过 **60 秒**直接拒绝
- 文档给出的校验样例：`key=7dc6035da7874b5b9bc245bd28017290&nonce=63yeike7dy6c2kjd&secret=eiru73y343r36fdi&timestamp=1524662065` → `sha1 = 5960caf5c9675e9b4cad58ef46bf722b5413e9fa`（这是文档自带的样例值，不是可用凭据）

**申请方式（官方原文）**：注册 LCSC 账号 → 提交公司网站、营业执照（或等效证件）、联系方式、预估订单量、合作模式 → 发邮件到 `support@lcsc.com` 申请 API key。

**关键词搜索 `GET /rest/wmsc2agent/search/product` 的查询参数**

| 参数 | 必需 | 说明 |
|---|---|---|
| `key` | 是 | API key |
| `keyword` | 是 | Sku / MPN / Category / Manufacturer |
| `nonce` | 是 | 16 位随机串 |
| `signature` | 是 | 签名 |
| `timestamp` | 是 | 请求时间戳 |
| `match_type` | 否 | `exact`（默认，精确匹配 mpn）/ `fuzzy` |
| `current_page` | 否 | 默认 1 |
| `page_size` | 否 | 默认 100（文档另注「每页最多返回 30 个」） |
| `is_available` | 否 | `true` 只返回有库存 |
| `is_pre_sale` | 否 | 默认 `false` |
| `currency` | 否 | `USD` / `CNY` / `EUR` / `HKD` |

**实测（无 key，验证路径有效性与错误语义）**

```bash
curl -sS --ssl-no-revoke -m 25 \
  "https://ips.lcsc.com/rest/wmsc2agent/search/product?keyword=C8734"
# → HTTP 200  {"success":false,"code":424,"message":"Key Is Required .","result":null}

curl -sS --ssl-no-revoke -m 25 \
  "https://ips.lcsc.com/rest/wmsc2agent/category/product/1?key=x&nonce=y&timestamp=1&signature=z"
# → HTTP 200  {"success":false,"code":428,"message":"Timestamp expired.","result":null}
```

四个 Products 端点（`search/product`、`product/info/{n}`、`category`、`brand`）**全部返回 `code:424 Key Is Required`**，证明路径正确、只差凭据。**注意 HTTP 状态码恒为 200，错误在 body 里**。

| 项 | 内容 |
|---|---|
| 鉴权 | 必须，`key`+`nonce`+`timestamp`+`signature(sha1)` |
| 实测结果 | 🟡 路径有效（424 = 缺 key），业务不可用（无凭据） |
| 稳定性评估 | 高。正式商业接口，有错误码表和 SLA 语义；但接入周期取决于商务审核。 |

### 1.4 ✅ `easyeda.com/api/eda/product/list` —— **匿名可用，选型搜索首选**

这是本次调研最关键的发现之一：EasyEDA 自家商品接口无鉴权、无 key、无限流表现，直接返回 LCSC 的型号/价格阶梯/库存/封装/厂牌。

**请求样例**

```bash
curl -sS --ssl-no-revoke -m 30 \
  "https://easyeda.com/api/eda/product/list?keyword=STM32F103C8T6&currentPage=1&pageSize=25"
```

| 项 | 内容 |
|---|---|
| URL | `https://easyeda.com/api/eda/product/list` |
| 方法 | GET |
| 鉴权 | **无** |
| 必填参数 | `keyword` |
| 可选参数 | `currentPage`（1 起）、`pageSize` |
| 实测结果 | ✅ HTTP 200，`total: 4`，3464 字节（`pageSize=25`） |

**响应结构（实测）**

```
{ "code": 200, "msg": null,
  "result": {
    "total": 4,
    "paramList": [ {"parameterName":"Package","parameterValueList":[...]},
                   {"parameterName":"Category","parameterValueList":[...]},
                   {"parameterName":"Manufacturer","parameterValueList":[...]} ],
    "productList": [ {...} ]
  } }
```

`paramList` 是**可用的分面筛选项**（封装 / 分类 / 厂牌），可直接喂给选型 Agent 做收窄。

**`productList[]` 单元素全字段（实测 C8734，共 11 个字段）**

| 字段路径 | 示例值 | 说明 |
|---|---|---|
| `productList[].number` | `"C8734"` | **LCSC 编号（C 码）**，全链路主键 |
| `productList[].mpn` | `"STM32F103C8T6"` | 厂牌型号 |
| `productList[].manufacturer` | `"ST"` | 厂牌 |
| `productList[].package` | `"LQFP-48(7x7)"` | 封装 |
| `productList[].stock` | `41535` | 库存 |
| `productList[].price` | `[[1,"1.4605","1.4605"],[10,"1.2620","1.2620"],[30,"1.1215","1.1215"],[250,"0.9941","0.9941"],[500,"0.9346","0.9346"],[1000,"0.9114","0.9114"]]` | **价格阶梯**：`[起订量, 单价, 单价]`（字符串型数字） |
| `productList[].ifRoHS` | `true` | RoHS |
| `productList[].url` | `"/product-detail/...STM32F103C8T6_C8734.html"` | 相对路径 |
| `productList[].image` | `[{"sort":1,"type":"front","900x900":"https://assets.lcsc.com/...","224x224":"...","96x96":"..."}]` | 多尺寸图 |
| `productList[].mfrLink` | `"/brand-detail/74.html"` | 厂牌页 |
| — | — | ⚠️ **无 MOQ 字段、无「基础库/扩展库」字段**，需走 1.5 的详情接口补齐 |

**边界实测**

| 测试 | 结果 |
|---|---|
| `pageSize=100` | 200，51,817 字节，1.30 s |
| `pageSize=500` | 200，275,331 字节，2.79 s（**未报错，说明上限 ≥500**） |
| `keyword=电阻`（中文） | 200，`total: 0` → **不支持中文检索**，只能型号/英文/分类词 |
| `keyword=C8734` | 200，**`total: 115`** → 模糊匹配，**不能当精确查询用** |
| `wd=STM32F103C8T6`（错误参数名） | 200，`{"resultCode":"0004","message":"throw unkown exceptions, Failed to get data!"}` |
| 限流：连续 12 次 | **全部 200**，耗时 0.55–1.96 s，无 429、无验证码 |
| `productType=1` 附加参数 | 无副作用（返回同结构） |

| 项 | 内容 |
|---|---|
| 稳定性评估 | **高**。无鉴权、无签名、结构稳定、字段少而干净。适合做搜索第一跳。**风险**：非文档化接口，随时可能变；无 SLA；价格是商城零售价（USD 口径）。 |

### 1.5 ✅ `easyeda.com/api/products/{C码}/components` —— **详情/符号/封装/MOQ 主数据源**

**请求样例**

```bash
curl -sS --ssl-no-revoke -m 30 \
  "https://easyeda.com/api/products/C8734/components?version=6.4.19.5"
```

| 项 | 内容 |
|---|---|
| URL | `https://easyeda.com/api/products/{lcsc_id}/components` |
| 方法 | GET |
| 鉴权 | **无** |
| 参数 | `version`（实测 `6.4.19.5` 可省略，带上与 official 客户端一致） |
| 实测结果 | ✅ HTTP 200，91,466 字节（C8734）；12,901 字节（C25744 电阻） |

**顶层结构**

```
{ "success": true, "code": 0,
  "result": {
    "uuid","title","description","docType","type","thumb",
    "szlcsc": {...}, "lcsc": {...}, "owner": {...}, "tags": [...],
    "updateTime","updated_at",
    "dataStr": {head, canvas, shape, BBox, colors},     ← 原理图符号
    "subparts": {...}, "verify", "SMT", "datastrid", "jlcOnSale",
    "packageDetail": {"uuid","title","docType","updateTime","owner",
                      "datastrid","writable",
                      "dataStr": {head, canvas, shape, layers, objects, BBox, netColors}}  ← PCB 封装
  } }
```

**关键字段路径（全部实测）**

| 字段路径 | C8734 实测值 | 用途 |
|---|---|---|
| `result.uuid` | `"7347be22b5856eba3ffccb74c7404572"` | **器件 uuid**，落库主键 |
| `result.title` | `"STM32F103C8T6"` | 型号 |
| `result.description` | `"ARM Cortex-M3 32-bit MCU, 64 KB Flash, ... Tray"` | 描述 |
| `result.docType` | `2` | 2 = 符号 |
| `result.SMT` | `true` | **是否可 SMT 贴片** |
| `result.jlcOnSale` | `1` | **嘉立创在售标记** |
| `result.verify` | `true` | 官方校验通过 |
| `result.lcsc.number` | `"C8734"` | LCSC 编号 |
| `result.lcsc.min` | `1` | **MOQ 最小起订量** |
| `result.lcsc.step` | `1` | 价格阶梯步长 |
| `result.lcsc.price` | `2.3981` | 单价 |
| `result.lcsc.stock` | `10693` | 库存 |
| `result.lcsc.url` | `https://lcsc.com/product-detail/...` | 商城链接 |
| `result.szlcsc.min` / `.price` / `.stock` | `1` / `14.18` / `20212` | **中国站（RMB）口径**：MOQ / 单价 / 库存 |
| `result.szlcsc.image` | `//image.lceda.cn/szlcsc/C8734.jpg` | 图 |
| `result.dataStr.head.c_para["Supplier Part"]` | `"C8734"` | C 码 |
| `result.dataStr.head.c_para["Manufacturer Part"]` | `"STM32F103C8T6"` | 型号 |
| `result.dataStr.head.c_para["Manufacturer"]` | `"ST(意法半导体)"` | 厂牌（中文） |
| `result.dataStr.head.c_para["package"]` | `"LQFP-48_L7.0-W7.0-P0.50-LS9.0-BL"` | **封装名（用于生成 PCB 封装引用）** |
| `result.dataStr.head.c_para["JLCPCB Part Class"]` | `"Extended Part"` | **基础库/扩展库判定（核心）** |
| `result.dataStr.head.c_para["pre"]` | `"U?"` | 位号前缀 |
| `result.dataStr.head.uuid` | `"7347be22..."` | 与 `result.uuid` 一致 |
| `result.dataStr.head.docType` | `"2"` | 符号 |
| `result.dataStr.shape` | 长度 **50** 的字符串数组 | **符号矢量定义** |
| `result.dataStr.BBox` | `{"x":312.6,"y":174.2,"width":175.1,"height":250.8}` | 符号包围盒 |
| `result.packageDetail.title` | `"LQFP-48_L7.0-W7.0-P0.50-LS9.0-BL"` | **封装名** |
| `result.packageDetail.docType` | `4` | 4 = PCB 封装 |
| `result.packageDetail.dataStr.shape` | 长度 **151** 的字符串数组 | **封装矢量定义** |
| `result.packageDetail.dataStr.layers` | 数组 | 封装层表 |
| `result.packageDetail.dataStr.objects` | 数组 | 封装对象 |

**符号格式（`dataStr.shape`，EasyEDA 自有文本格式，非 KiCad/Gerber）**

```
R~325~175~2~2~150~250~#880000~1~0~none~gge1~0~
E~330~180~1.5~1.5~#880000~1~0~#880000~gge2~0
P~show~0~1~315~185~180~gge41~0^^315~185^^M315,185h10~#880000^^1~328.7~189~0~VBAT~start~~~#0000FF^^...
```

`R` = 矩形、`E` = 椭圆、`P` = 引脚（`P~show~0~<引脚号>~<x>~<y>~<旋转>`，`^^` 分隔引脚名/电气类型/端点）。**这是可解析的，不是图片。**

**封装格式（`packageDetail.dataStr.shape`）**

```
CIRCLE~573.2835~-209.3335~0.1181~0.2362~101~gge293~0~~
SOLIDREGION~100~~M 601.3742 -212.05 L 601.3742 -213.3098 L ...~cutout~gge107~~~~0
SOLIDREGION~100~~M 601.3742 -209.3335 L 601.3742 -212.0894 L ...~solid~gge108~~~~0
```

`CIRCLE`、`SOLIDREGION`（`solid`/`cutout`）、`TRACK`、`PAD`、`TEXT` 等；坐标单位是 EasyEDA 的 10 mil 网格。

**基础库 vs 扩展库（实测对照）**

| 器件 | `JLCPCB Part Class` | `lcsc.min`(MOQ) | `lcsc.step` | `SMT` | 封装 shape 数 |
|---|---|---|---|---|---|
| C8734 STM32F103C8T6 | `"Extended Part"` | 1 | 1 | true | 151 |
| C25744 0402 10 kΩ (厚声) | `"Basic Part"` | **100** | **100** | true | 11 |

C25744 的 `c_para` 还多带 `"nameAlias":"Value"` 与 `"Value":"10kΩ"` —— **阻容类基础库器件把参数值放在 `c_para.Value`**，这对自动选型很关键。

| 项 | 内容 |
|---|---|
| 稳定性评估 | **高**。结构与 `easyeda2kicad` 官方客户端一致（见第 3 节），字段语义稳定。**风险**：非文档化；`version` 参数暗示未来可能按版本变更格式；Symbol 格式无公开语法文档，需自行逆向（easyeda2kicad 已做过，可直接参考其 `parameters_easyeda.py`）。 |

### 1.6 ✅ JLCPCB SMT 器件库接口 —— **BOM 成本与贴片可行性的唯一判据**

这条接口是「能不能贴片、要不要上料费、基础库还是扩展库」的权威数据源。

**请求样例**

```bash
curl -sS --ssl-no-revoke -m 30 \
  -H 'Content-Type: application/json' \
  -X POST \
  -d '{"keyword":"STM32F103C8T6","currentPage":1,"pageSize":25}' \
  "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList"
```

| 项 | 内容 |
|---|---|
| URL | `https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList` |
| 方法 | **POST（GET → 405 Method Not Allowed）** |
| 鉴权 | **无** |
| Content-Type | `application/json` |
| Body | `{"keyword": "", "currentPage": 1, "pageSize": 25, "componentLibraryType": "base" \| "expand"（可选）}` |
| 实测结果 | ✅ HTTP 200，81,245 字节（pageSize=25，keyword=STM32F103C8T6） |

**响应结构**

```
{ "code": 200,
  "data": { "componentPageInfo": { "total": 25, "list": [ {...67 个字段...} ] } } }
```

**`list[]` 共 67 个字段（实测枚举）。与选型直接相关的：**

| 字段 | C8734 实测值 | 说明 |
|---|---|---|
| `componentCode` | `"C8734"` | **LCSC C 码（主键）** |
| `componentModelEn` | `"STM32F103C8T6"` | 型号 |
| `componentBrandEn` | `"STMicroelectronics"` | 厂牌 |
| `componentSpecificationEn` | `"LQFP-48(7x7)"` | **封装** |
| `componentLibraryType` | `"expand"` | **`"base"` 基础库 / `"expand"` 扩展库** |
| `stockCount` | `206519` | 库存 |
| `minPurchaseNum` | `1` | **MOQ** |
| `preMinPurchaseNum` | `7` | 预处理最小数 |
| `encapsulationNumber` | `250` | **整盘数量（reel qty）** |
| `leastPatchNumber` | `0` | 最小贴片数 |
| `lossNumber` | `0` | **损耗数**（备料损耗，直接影响下单量） |
| `componentPrices` | `[{"startNumber":1,"endNumber":9,"productPrice":1.4471},...,{"startNumber":1000,"endNumber":-1,"productPrice":0.9030}]` | **价格阶梯（SMT 口径）**，`endNumber:-1` = 无上限 |
| `buyComponentPrices` | 同结构 | 采购价阶梯 |
| `initialPrice` | `1.4471` | 首档单价 |
| `fullReelPrice` | `null` | 整盘价 |
| `shopCostPrice` | `5.28963` | 商城成本价 |
| `dataManualUrl` | `"https://www.lcsc.com/datasheet/lcsc_datasheet_2302211130_STMicroelectronics-STM32F103C8T6_C8734.pdf"` | **数据手册 PDF 直链** |
| `dataManualOfficialLink` | 原厂链接 | 官方 datasheet |
| `attributes` | `[{"attribute_name_en":"Operating Temperature","attribute_value_name":"-40℃~+85℃"},{"attribute_name_en":"CPU Maximum Speed","attribute_value_name":"72MHz"},...]` | **结构化参数键值对（选型核心）** |
| `describe` | `"-40℃~+85℃ 12bit 20KB 2V~3.6V 32 Bit 37 64KB 72MHz ARM Cortex-M3 Built-in FLASH LQFP-48(7x7) Microcontrollers (MCU/MPU/SOC) ROHS"` | 参数拼接摘要 |
| `componentTypeEn` | `"Microcontrollers (MCU/MPU/SOC)"` | 分类 |
| `firstSortName` / `secondSortName` / `componentTypeEn` | 三级分类 | 分类树 |
| `erpComponentName` | `"主流增强型ARM Cortex-M3 MCU，具有64 KB Flash、72 MHz CPU、电机控制、USB和CAN"` | 中文描述 |
| `lcscGoodsUrl` | `https://www.lcsc.com/product-detail/..._C8734.html` | 商城链接 |
| `preferredComponentFlag` | `true` | 优选料 |
| `assemblyComponentFlag` | — | 装配标记 |
| `rohsFlag` / `rohsUrl` | — | RoHS |
| `componentProductType` | `0` | 品类 |
| `componentSource` | `"shop"` | 来源 |
| `componentAlternativesCode` / `replaceUrlSuffix` | — | **替代料**（选型缺料兜底用） |
| `componentImageUrl` / `imageList` / `productBigImageAccessIdUrl` | OSS 签名 URL（`x-oss-expires=1800` 半小时过期） | 图片，**链接会过期** |
| `isBuyComponent` / `noBuyReason` | `"1"` / `null` | 可采购性 |

**基础库/扩展库全量计数（实测，翻页去重）**

```bash
# 基础库
curl -sS --ssl-no-revoke -m 30 -H 'Content-Type: application/json' -X POST \
  -d '{"keyword":"","currentPage":1,"pageSize":1,"componentLibraryType":"base"}' \
  "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList"
# → "total": 351

# 扩展库
# （同上，componentLibraryType 换成 "expand"）
# → "total": 7333293

# 不限类型
# → "total": 7333644
```

对 `base` 分页取 4 页 × 100 条，`componentCode` 去重后 **= 351**，与 `total` 完全一致。

| 项 | 内容 |
|---|---|
| 稳定性评估 | **中高**。匿名可用、单次可拉 500 条（3.5 MB）、有完整参数与阶梯价。**风险**：(1) 图片 URL 是带 OSS 临时签名的，30 分钟过期，不能落库；(2) 接口属海外站口径（USD、海外库存），与中国站 `szlcsc` 库存/价格有差异（如 C8734 海外 206,519 / 中国 20,212）；(3) 非文档化。 |

---

## 2. 嘉立创EDA 官方库 / DOM 数据

### 2.1 按型号查 uuid：`POST /api/components/searchByNumbers`（✅ 匿名）

**请求样例**

```bash
curl -sS --ssl-no-revoke -m 25 \
  -H "Content-Type: application/x-www-form-urlencoded; charset=UTF-8" \
  -H "Referer: https://easyeda.com/" \
  --data-urlencode 'numbers=["C8734","C25744"]' \
  "https://easyeda.com/api/components/searchByNumbers"
```

**实测响应（完整）**

```json
{"success":true,"code":0,"result":[
 {"uuid":"6c2bedbae9fbd358441dfb9948555b9c","puuid":"fafd024f554e426eb74cf4a204aa88b0","number":"C25744","step":"026a4a15ab5c4a92ac0e421d6d013717"},
 {"uuid":"7347be22b5856eba3ffccb74c7404572","puuid":"4a13c433861640209b7106f419770da9","number":"C8734","step":"a4b96ad857dc48c08dab3d0efdf20aec"}]}
```

| 字段 | 说明 |
|---|---|
| `result[].uuid` | 器件 uuid（= `components` 接口的 `result.uuid`） |
| `result[].puuid` | 父/包 uuid |
| `result[].number` | C 码 |
| `result[].step` | **3D 模型 id（不是 uuid！）**，喂给 `modules.easyeda.com` |

`numbers[]=C8734&numbers[]=C25744` 的数组形式**同样可用**（实测返回一致）。body 是 **form-urlencoded 里的 JSON 数组**，不是 JSON body —— 这点容易踩坑。

### 2.2 拉 SYMBOL / FOOTPRINT 定义 JSON：✅ 可

见 1.5。核心映射：

| 目标 | 字段 |
|---|---|
| SYMBOL 定义 | `result.dataStr`（`head`/`shape`/`BBox`/`colors`/`canvas`） |
| FOOTPRINT 定义 | `result.packageDetail.dataStr`（`head`/`shape`/`layers`/`objects`/`BBox`/`netColors`） |
| 封装名 | `result.packageDetail.title` = `dataStr.head.c_para.package` |
| uuid | `result.uuid` |
| libraryUuid | **未确认**。响应里没有名为 `libraryUuid` 的字段；`puuid`（父 uuid）在 `searchByNumbers` 里返回、在 `components` 的 `head` 里也出现，**是否等价于 libraryUuid 未确认**。 |

> 结论：**不需要 `libraryUuid` 也能完整重建符号与封装**——`dataStr` + `packageDetail.dataStr` 已包含全部几何。

### 2.3 ✅ 预渲染 SVG：`GET /api/products/{C码}/svgs`

```bash
curl -sS --ssl-no-revoke -m 30 "https://easyeda.com/api/products/C8734/svgs"
# → 200，80,287 字节
# result[] = [{ "component_uuid":"7347be22...", "updateTime":1750141599,
#               "svg":"<svg xmlns=\"http://www.w3.org/2000/svg\" ...>" }]
```

每个 symbol unit 一条 + 最后一条是 footprint（多 unit 器件会有多条 symbol）。**适合做 Agent 的「给人看」预览，不适合做几何计算。**

### 2.4 ✅ 3D 模型：OBJ + STEP 都能下

```bash
# OBJ（带 mtl 颜色）
curl -sS --ssl-no-revoke -m 60 \
  "https://modules.easyeda.com/3dmodel/a4b96ad857dc48c08dab3d0efdf20aec" -o part.obj
# → 200，3,839,532 字节，内容以 "v 2.635 -4.200012 0.020855 ... newmtl 1 ..." 开头

# STEP AP214
curl -sS --ssl-no-revoke -m 60 \
  "https://modules.easyeda.com/qAxj6KHrDKw4blvCG8QJPs7Y/a4b96ad857dc48c08dab3d0efdf20aec" -o part.step
# → 200，9,782,981 字节，内容以 "ISO-10303-21;HEADER;FILE_DESCRIPTION(('STEP AP214'),'1');
#    FILE_NAME('LQFP-48_L7.0-W7.0-H1.4-LS9.0-P0.50...'" 开头
```

注意用的是 `searchByNumbers` 返回的 **`step`**，不是 `uuid`。用 uuid 请求会得到 `404 NoSuchKey`（S3 错误 XML）——**实测已验证**。

### 2.5 🟡 `pro.easyeda.com/api/v2/*` —— 需登录态

```bash
curl -sS --ssl-no-revoke -m 25 \
  "https://pro.easyeda.com/api/v2/components/7347be22b5856eba3ffccb74c7404572"
# → 200  {"success":false,"code":404,"message":"Component not found"}
```

`easyeda2kicad` 源码里对这 5 个 v2 端点都标注了 `# requires auth`：

| 路径 | 备注 |
|---|---|
| `/api/v2/components/{uuid}` | 需 auth |
| `/api/v2/components/searchByIds` | 需 auth |
| `/api/v2/devices/{uuid}` | 需 auth |
| `/api/devices/searchByIds` | 需 auth |
| `/api/documents/{uuid}/datastrid` | 需 auth |

| 项 | 内容 |
|---|---|
| 鉴权 | 需 Pro 账号 Cookie/Token（**未实测取得，未确认具体 header 名**） |
| 实测结果 | 🟡 匿名返回 `Component not found` |
| 稳定性评估 | 专业版接口，鉴权后字段更全（含 device 层），但对 Agent 不是必需——1.5 的 legacy 接口已够。 |

---

## 3. 第三方工具的数据路径（easyeda2kicad / easyeda-eda-api）

**方法**：不抓 GitHub（本机 fake-IP DNS 拦截），改从 PyPI 拉 wheel 解包读源码。可复现：

```bash
# 1) 取 wheel 直链
curl -sS --ssl-no-revoke -m 30 "https://pypi.org/pypi/easyeda2kicad/json" -o e2k.json
# 2) 下载并解包（Node 从 JSON 里取 urls[].url）
curl -sSL --ssl-no-revoke -m 60 -o e2k.whl "<wheel_url>"
mkdir e2k && tar -xf e2k.whl -C e2k
grep -rnE 'https://|/api/' e2k/easyeda2kicad/easyeda/easyeda_api.py
```

实测版本：**easyeda2kicad 1.0.1**（PyPI `info.version`），wheel 68,704 字节。

**源码里的端点常量（`easyeda_api.py` 第 34–50 行，逐字）**

```python
API_BASE_LEGACY = "https://easyeda.com"
API_ENDPOINT = "https://easyeda.com/api/products/{lcsc_id}/components"
ENDPOINT_SVG = "https://easyeda.com/api/products/{lcsc_id}/svgs"
ENDPOINT_3D_MODEL = "https://modules.easyeda.com/3dmodel/{uuid}"
ENDPOINT_3D_MODEL_STEP = "https://modules.easyeda.com/qAxj6KHrDKw4blvCG8QJPs7Y/{uuid}"

API_BASE_V2 = "https://pro.easyeda.com"
ENDPOINT_V2_SEARCH_BY_NUMBERS = "/api/components/searchByNumbers"
ENDPOINT_V2_COMPONENT = "/api/v2/components/{uuid}"          # requires auth
ENDPOINT_V2_COMPONENT_SEARCH_BY_IDS = "/api/v2/components/searchByIds"  # requires auth
ENDPOINT_V2_DEVICE = "/api/v2/devices/{uuid}"                # requires auth
ENDPOINT_V2_DEVICE_SEARCH_BY_IDS = "/api/devices/searchByIds"  # requires auth
ENDPOINT_V2_DOCUMENT_DATASTR = "/api/documents/{uuid}/datastrid"  # requires auth

JLCPCB_SEARCH_API = "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList"
```

**它取数从哪来 → 一句话总结**

> easyeda2kicad **不自己建库**，全部实时打 `easyeda.com` 的两个匿名接口：`/api/products/{C码}/components` 拿符号+封装+参数，`/api/products/{C码}/svgs` 拿预览，`modules.easyeda.com` 拿 3D；**LCSC 编号 ↔ uuid 的映射走 `POST /api/components/searchByNumbers`**；器件搜索用的是 **JLCPCB 的 `selectSmtComponentList`**，不是 LCSC 商城接口。

它的 `search_jlcpcb_components()` 字段映射（源码 docstring 原文）也印证了第 1.6 节的字段语义：

```
returns dict with 'total' and 'results'; each result contains:
lcsc, name, model, brand, package, category, stock, type, price,
price_breaks, min_qty, reel_qty, description, url, datasheet, attributes.
part_type: "base" = Basic, "expand" = Extended.
```

对应关系：`lcsc←componentCode`、`model←componentModelEn`、`brand←componentBrandEn`、`package←componentSpecificationEn`、`type←componentLibraryType`、`price_breaks←componentPrices`、`min_qty←minPurchaseNum`、`reel_qty←encapsulationNumber`、`datasheet←dataManualUrl`、`attributes←attributes[]`（它把 `attribute_value_name == "-"` 的空值过滤掉了，这是个实用做法）。

**参考包内其他模块**：`easyeda_importer.py`（EasyEDA 文本格式 → 中间模型）、`parameters_easyeda.py`（字段 dataclass）、`easyeda_svg_renderer.py`、`svg_path_parser.py`。**这三份是解读 Symbol/Footprint 私有格式的现成参考实现。**

---

## 4. 嘉立创 PCB 工艺能力与 DFM 规则

### 4.1 数据源（两个官方页面，均可程序化解析）

| # | 来源 | URL | 实测 |
|---|---|---|---|
| A | **嘉立创（中国）工艺能力总览** | `https://www.jlc.com/portal/vtechnology.html` | ✅ 200，162,329 字节，**129 行数据表** |
| B | JLCPCB（海外）PCB Capabilities | `https://jlcpcb.com/capabilities/pcb-capabilities` | ✅ 200，141,309 字节，**69 行数据表**（Element-UI `<tr class="el-table__row">`） |
| C | 嘉立创 BOM/坐标文件规范 | `https://jlc.com/portal/server_guide_48022.html`（301 → `www.jlc.com`） | ✅ 200，233,896 字节 |
| D | 嘉立创 BOM 清单格式规范 | `https://jlc.com/portal/server_guide_19337.html` | 301 → 200 |

**A 的可解析性（实测）**：纯服务端渲染 HTML，`<tr><td>项目</td><td>加工能力</td><td>工艺详解</td><td>图文说明</td></tr>`，`<br>` 分隔多值。用 20 行 Node 脚本即可抽成结构化表：

```bash
curl -sS --ssl-no-revoke -m 40 "https://www.jlc.com/portal/vtechnology.html" -o vtech.html
# 提取：/<tr[^>]*>[\s\S]*?<\/tr>/g  →  cells: /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g
# 清洗：<br> → "|"；去标签；压缩空白
```

**B 的可解析性**：同样是 SSR HTML，行结构为 `<tr class="el-table__row"> ... <td><div class="cell"><div>值</div></div></td>`，按 `<td>` 切分后去标签即可。

> ⚠️ **重要**：A 与 B 是**同一集团的两套口径**，数值大部分一致但不完全相同（例如层数：中国站写「1~64 层」，海外站写「1-32 Layers」；板厚：中国站 0.4–4.8 mm，海外站 0.4–4.5 mm）。**做 DFM 判定时必须以实际下单站点为准**，不能混用。

### 4.2 可判定规则表（规则名 / 推荐值 / 极限值 / 来源）

> 「极限值」= 官方明示的绝对下限或「非常规、加价、慎用」值；「推荐值」= 官方建议值或无标注时的常规能力。来源 A = `jlc.com/portal/vtechnology.html`，B = `jlcpcb.com/capabilities/pcb-capabilities`。

#### 4.2.1 线路（线宽/线距）

| 规则名 | 推荐值 | 极限值 | 来源 URL |
|---|---|---|---|
| 最小线宽/线距（1 oz，单/双面板） | 0.10 / 0.10 mm（4/4 mil） | 同左（常规能力） | A, B |
| 最小线宽/线距（1 oz，多层板） | 0.09 / 0.09 mm（3.5/3.5 mil） | BGA 扇出局部 3 mil（0.076 mm） | A, B |
| 最小线宽/线距（1.5 oz，6 层） | 0.13 / 0.13 mm（5/5 mil） | 同左 | A, B |
| 最小线宽/线距（2 oz，双面） | 0.16 / 0.16 mm（6.5/6.5 mil） | 同左 | A, B |
| 最小线宽/线距（2 oz，多层） | 0.15 / 0.15 mm（6/6 mil） | 同左 | A, B |
| 最小线宽/线距（2.5 oz，双面） | 0.2 / 0.2 mm（8/8 mil） | 同左 | A, B |
| 最小线宽/线距（3.5 oz，双面） | 0.25 / 0.25 mm（10/10 mil） | 同左 | A, B |
| 最小线宽/线距（4.5 oz，双面） | 0.3 / 0.3 mm（12/12 mil） | 同左 | A, B |
| 最小线宽/线距（5 oz，双面） | 0.35 / 0.35 mm（14/14 mil） | 同左 | A |
| 最小线宽/线距（6 oz，双面） | 0.45 / 0.45 mm（18/18 mil） | 同左 | A |
| 线宽公差 | ±20% | —（0.1 mm 线实板 0.08–0.12 合格） | A, B |
| 焊盘边到线边间距（1 oz） | ≥0.1 mm（尽量大于） | BGA 焊盘到线 0.09 mm | A, B |
| 同网络线距（same-net track spacing） | 0.25 mm | — | B |
| 内层过孔到铜间距 | 0.2 mm | — | B |
| 内层 PTH 焊盘到铜间距 | 0.3 mm | — | B |
| PTH 到线间距 | 0.35 mm | 0.28 mm | B |
| NPTH 到线间距 | 0.2 mm | — | B |
| 过孔孔边到孔边 | 0.2 mm | — | A, B |
| SMD 焊盘间距（不同网络） | ≥0.15 mm | 最小焊盘 0.25×0.25 mm | B |
| 网格铺铜（hatched grid）宽/距 | 0.25 mm | — | B |

#### 4.2.2 孔与焊环

| 规则名 | 推荐值 | 极限值 | 来源 URL |
|---|---|---|---|
| 钻孔孔径（单面板） | 0.3 – 6.3 mm | ≥6.3 mm 改用铣槽 | A, B |
| 钻孔孔径（双面/多层） | 0.15 – 6.3 mm | 0.10 mm 微孔：限板厚 ≤1 mm 且沉金/OSP，费用高 | A, B |
| 铝基板最小钻孔 | 0.65 mm | — | A, B |
| 铜基板最小钻孔 | 1.0 mm | — | A, B |
| 孔径公差（插件孔） | +0.13 / −0.08 mm | — | A, B |
| 孔径公差（压接孔） | ±0.05 mm | 孔径范围 0.55–2.0 mm，限多层沉金/OSP 圆孔，需备注 | A, B |
| 孔径公差（NPTH） | ±0.1 mm | — | A |
| 孔位公差 | ±0.075 mm | — | B |
| 平均孔壁镀铜厚度 | 18 μm | — | B |
| 最小过孔（单面板） | 0.3 mm 内径 / 0.5 mm 外径 | NPTH only | A, B |
| 最小过孔（双面/多层） | 0.15 mm 内径 / 0.25 mm 外径 | 0.10 mm 内径 / 0.20 mm 外径（板厚 ≤1 mm，沉金/OSP） | A, B |
| 过孔外径与内径差 | 外径 ≥ 内径 + 0.15 mm | 最小 +0.1 mm | A, B |
| PTH 焊环（有铜插件孔，1 oz，双面） | ≥0.25 mm | 0.18 mm | A, B |
| PTH 焊环（有铜插件孔，1 oz，多层） | ≥0.20 mm | 0.15 mm | A, B |
| NPTH 焊环（无铜插件孔） | ≥0.45 mm | 低于此值可能无焊盘/成线圈 | A, B |
| BGA 焊盘直径 | ≥0.2 mm（中国站 ≥0.25 mm） | 0.2–0.25 mm 必须沉金 | A, B |
| BGA 焊盘到线 | ≥0.1 mm | 多层 0.09 mm | A, B |
| 有铜槽孔最小槽宽 | 双面 0.5 mm / 多层 0.35 mm | 槽长 ≥ 2× 槽宽 | A, B |
| 无铜槽孔最小槽宽 | 1.0 mm | 槽边到铺铜 ≥0.2 mm | A, B |
| 槽孔公差（有铜） | +0.13 / −0.08 mm | — | B |
| 槽孔公差（无铜） | ±0.2 mm | — | B |
| 半孔（castellated）孔径 | ≥0.5 mm | 孔到板边 ≥1 mm，孔到孔 ≥0.5 mm，板 ≥10×10 mm，厚 ≥0.6 mm | A, B |
| 包边（plated edges） | 板 ≥10×10 mm，厚 ≥0.6 mm | 需 ≥3 组 3 mm 宽无铜连接位；不支持喷锡 | A, B |
| 沉孔（countersink） | 90° / 135°，Ø0.5–6.4 mm | 通孔 ≥0.3 mm，深 ≥0.1 mm，安全距 ≥0.2 mm，余厚 ≥0.2 mm | A, B |
| 盲槽（blind slot） | 宽 ≥1.0 mm，深 ≥0.2 mm | 环宽 ≥0.3 mm，安全距 ≥0.2 mm，余厚 ≥0.2 mm | A, B |
| 背钻（backdrill） | 通孔 Ø0.2–0.5 mm | 背钻 Ø = 通孔 +0.2 mm，介质厚 ≥0.15 mm，安全距 ≥0.2 mm | A, B |
| 异形孔/方孔 | 不支持直角矩形孔/槽 | — | B |

#### 4.2.3 阻焊 / 字符

| 规则名 | 推荐值 | 极限值 | 来源 URL |
|---|---|---|---|
| 阻焊开窗 | 焊盘:开窗 = 1:1（2025-06 LDI 升级后） | 可要求单边 ≥0.02 mm 由工程调整；开窗到线 ≥0.09 mm | A, B |
| 阻焊桥（1 oz，绿/红/黄/蓝/紫） | 焊盘间距 ≥0.10 mm | 低于此值开通窗（不保桥） | A, B |
| 阻焊桥（1 oz，黑/白） | 焊盘间距 ≥0.13 mm | 同左 | B |
| 阻焊桥（2 oz，任意色） | 焊盘间距 ≥0.20 mm | 同左 | A, B |
| 阻焊厚度 | ≥10 μm | — | A, B |
| 阻焊介电常数 | 3.8 | — | B |
| 过孔塞油墨 | 过孔 Ø0.15–0.5 mm，双面盖油 | 单面开窗且 Ø<0.4 mm 只能半塞（可能透光） | A, B |
| 过孔塞树脂/铜浆 + 盖帽 | Ø0.15–0.55 mm；盖帽铜厚 ≥10 μm | 6 层以上默认树脂塞孔 | A, B |
| 塞孔到其他开窗间距 | ≥0.35 mm | 塞孔 Ø ≤0.5 mm | B |
| 字符高度 | ≥1.0 mm（40 mil） | 低于此值不可辨识 | A, B |
| 字符线宽 | ≥0.1 mm | 低于此值印不出 | A, B |
| 字符到露铜焊盘 | ≥0.15 mm | 低于此值会掏空字符 | A, B |
| 字符宽高比 | 1:6 | — | B |

#### 4.2.4 板材 / 层数 / 尺寸 / 铜厚

| 规则名 | 推荐值 | 极限值 | 来源 URL |
|---|---|---|---|
| 层数 | 1–64（中国站）/ 1–32（海外站） | — | A, B |
| 板材 | FR-4 A 级（南亚/建滔/生益/宏瑞兴） | — | A, B |
| FR-4 介电常数 | 4.5（2 层）；7628 半固化片 4.4 / 3313 4.1 / 2116 4.16 | — | B |
| 板厚范围 | 0.4 – 4.8 mm（中国站）/ 0.4 – 4.5 mm（海外站） | FR4 可选 0.4/0.6/0.8/1.0/1.2/1.6/2.0 mm；≥2.5 mm 需 12 层以上 | A, B |
| 板厚公差（≥1.0 mm） | ±10% | — | A, B |
| 板厚公差（<1.0 mm） | ±0.1 mm | — | A, B |
| 成品外层铜厚（双面） | 1 / 2 / 2.5 / 3.5 / 4.5 / 5 / 6 oz | 6 层板新增 1.5 oz | A, B |
| 成品外层铜厚（多层） | 1 / 2 oz | — | A, B |
| 成品内层铜厚 | 0.5 / 1 / 2 oz（默认 0.5 oz） | — | A, B |
| 最大尺寸（FR4 1 层） | 606 × 510 mm | — | A, B |
| 最大尺寸（FR4 2 层） | 670 × 600 mm | 1020 × 600 mm（限指定工厂/工艺） | A, B |
| 最大尺寸（FR4 4 层） | 663 × 593 mm | 1016 × 596 mm（限指定工厂/工艺） | A, B |
| 最大尺寸（FR4 6–64 层） | 656 × 586 mm | — | A, B |
| 最大尺寸（高频板 / 铝基 / 铜基） | 590×438 / 602×506 / 480×286 mm | — | A, B |
| 最小尺寸（FR4/高频） | 3 × 3 mm | 板厚 <0.6 mm 需人工评审 | A, B |
| 最小尺寸（铝基/铜基） | 5 × 5 mm | — | A, B |
| 外形公差（铣边） | ±0.2 mm（普锣） | ±0.1 mm（精锣），精锣需 ≥50×50 mm 且 3 个 ≥1.5 mm 定位孔 | A, B |
| 外形公差（V 割） | ±0.4 mm | 板厚 ≥0.6 mm | A, B |
| 表面处理 | 有铅喷锡 / 无铅喷锡 / 沉金 / OSP | 6 层以上 FR4/HDI、板厚 ≤0.4 mm、高频板、铜基板、FPC 不做喷锡 | A, B |
| 阻抗控制 | 4/6/8/10/…/32 层支持 | 阻抗公差 ±10%（收费） | A, B |
| HDI | 4–32 层（一/二/三阶） | 盲孔 Ø0.075–0.125 mm（激光）；埋孔 0.15–0.55 mm，极限 0.10 mm | A, B |

#### 4.2.5 拼板 / 工艺边 / 分板

| 规则名 | 推荐值 | 极限值 | 来源 URL |
|---|---|---|---|
| 拼板间距 | ≥2 mm | 有钢片补强时 3 mm | A, B |
| 拼板尺寸 | 70 × 70 mm – 475 × 475 mm（V 割） | V 割最小 70 mm / 最大 475 mm | A, B |
| V 割：铜到板边 | ≥0.4 mm | — | A, B |
| V 割：板厚 | ≥0.6 mm | — | A, B |
| V 割：相邻两条 V 割线间距 | 3 mm | 2 mm | A, B |
| V 割：V 槽角度 | 25° | — | B |
| V 割：默认拼板间隙 | 0（零间隙） | 另一方向可用 1.6 / 2 mm | A, B |
| 铣边：铜到板边/槽边 | ≥0.2 mm | 铝基/铜基最小铣槽宽 1.6 mm | A, B |
| 邮票孔：非邮票孔处铜到板边 | ≥0.2 mm | — | A, B |
| 邮票孔：拼板间隙 | 1.6 mm 或 2 mm | — | A, B |
| 邮票孔：孔径 | 0.5–0.8 mm | 两孔间距 0.2–0.3 mm | B |
| 邮票孔：连接筋宽度 | ≥4 mm | 邮票孔连接 ≥5 mm | B |
| 工艺边宽度 | ≥3 mm | **嘉立创 SMT 需 5 mm** | A, B |
| 光学点（fiducial） | Ø1 mm，中心到板边 3.85 mm | 与定位孔间距 ≥0.5 mm | A, B |
| 定位孔 | Ø2 mm，4 个，其中一个错开 ≥5 mm 防呆 | — | A, B |

> ⚠️ 规则引擎注意：**「工艺边 3 mm」与「SMT 5 mm」是两个不同约束**——只做 PCB 是 3 mm，要贴片（SMT）就必须 5 mm。这条如果不区分，BOM 通过了但贴片会被退。

---

## 5. 制造文件规范

### 5.1 Gerber X2（线路层）

| 项 | 内容 |
|---|---|
| 规范 | **Gerber Layer Format Specification, Revision 2026.05**（最新）；上一版 2024.05 |
| 官方 PDF | `https://www.ucamco.com/files/downloads/file_en/554/gerber-layer-format-specification-revision-2026-05_en.pdf` |
| 上一版 PDF | `https://www.ucamco.com/files/downloads/file_en/456/gerber-layer-format-specification-revision-2024-05_en.pdf` |
| X2 说明 | `https://www.ucamco.com/files/downloads/file_en/125/gerber-layer-format-x2-faq_en.pdf` |
| 下载页 | `https://www.ucamco.com/en/gerber/downloads`（实测 ✅ 200，74,829 字节，PDF 链接可直接抓） |
| X1 vs X2 差异 | X2 在 X1 的 `%FS`/`%MO`/`%AD`/`%AM`/D01-D03 之外，新增三类属性：`%TF`（file attribute，如 `.FileFunction`）、`%TA`（aperture attribute）、`%TO`（object attribute）。X1 完全没有属性块。 |
| 配套 | Gerber Job Format Specification rev 2020.08：`.../file_en/435/gerber-job-format-specification-revision-2020-08_en.pdf`（`.gbrjob`，描述整包叠层/材料，适合 Agent 生成整包时一并产出） |

> **未确认**：嘉立创是否强制要求 X2（vs 接受 X1）。官方工艺页与 BOM 文档均未提及 Gerber 版本要求，需在下单页实测。

### 5.2 Excellon 钻孔

| 项 | 内容 |
|---|---|
| 现代规范 | **XNC Format Specification, Revision 2021.11**（Ucamco 接管的 Excellon 后继规范） |
| 官方 PDF | `https://www.ucamco.com/files/downloads/file_en/452/xnc-format-specification-revision-2021-11_en.pdf` |
| 说明 | Excellon 是老格式名，XNC 是其规范化继承者。实际生产中嘉立创/JLCPCB 两家均接受 `.drl`（Excellon）与 XNC。 |
| **未确认** | 嘉立创对钻孔文件的**具体格式强制要求**（是否必须 XNC、单位/零抑制约定）在公开工艺页未列明。 |

### 5.3 坐标文件（Pick & Place / CPL / Centroid）

**嘉立创官方规范（来源 C：`https://jlc.com/portal/server_guide_48022.html`）**

| 项 | 要求 |
|---|---|
| 文件格式 | 推荐 `.csv`；兼容 `.xls` / `.xlsx` / `.txt`；特定 EDA 的 `.318` |
| Excel 限制 | **只读第一个工作表、前 12 列**；禁用合并单元格/多级表头/隐藏列/空白标题行/合计行 |
| **必需字段** | `Designator`、`Mid X`、`Mid Y`、`Layer`、`Rotation` |
| 可选字段 | `Footprint`、`Ref X`、`Ref Y`、`Pad X`、`Pad Y`、`Comment` |
| **推荐字段顺序** | `Designator → Footprint → Mid X → Mid Y → Ref X → Ref Y → Pad X → Pad Y → Layer → Rotation → Comment` |
| 坐标单位 | 统一 mm，不得混用 mm/inch |
| 坐标原点 | `Mid X`/`Mid Y` 为元件中心点，原点与当前 PCB 一致 |
| 板面标识 | `Layer` 用 `T`/`B`（也接受 `Top`/`Bottom`），全文件一致 |
| 旋转角 | 纯数字角度，单位度，不得混入文字 |
| 板面完整性 | 顶层与底层器件放**同一个**坐标文件 |
| ⚠️ 底层旋转角 | 不同 EDA 对底层器件旋转角定义不同，**导入后必须复核底层极性件（二极管/电容/IC）** |
| ⚠️ 拼板 | 用拼板数据时坐标文件必须与拼板 PCB 图形对应 |

官方扩展格式样例（原文）：

```
Designator  Footprint   Mid X    Mid Y   Ref X    Ref Y   Pad X  Pad Y  Layer  Rotation  Comment
Y1          OSC-3225    18.644   52.959  18.648   52.959                 B      270       8MHz
U1          SOT-363     18.796   23.520  18.810   23.524                 B      180       3946
```

最简格式（五列，原文）：

```
Designator  Mid X    Mid Y    Layer  Rotation
Y1          18.644   52.959   B      270
U9          18.796   23.520   B      180
U20         26.822   72.390   T      90
```

**JLCPCB 口径（海外站，与上面基本一致）**

| 项 | 要求 |
|---|---|
| BOM 列 | `Comment`、`Designator`、`Footprint`、`JLCPCB Part #`（或称 `LCSC Part #`） |
| BOM 格式 | `.csv` / `.xls` / `.xlsx` |
| CPL 列 | `Designator`、`Mid X`、`Mid Y`、`Layer`、`Rotation` |
| CPL 格式 | `.csv` / `.txt` |
| 官方 sample BOM | `https://s3.amazonaws.com/helpscout.net/docs/assets/59f1de7804286313cffbb22c/attachments/60ee4acd9e87cb3d0124d284/Sample-BOM_JLCSMT.xlsx` |
| 大小写 | 系统会把位号统一转大写，**不要用 `r1` vs `R1` 区分两个器件** |

### 5.4 BOM（嘉立创 SMT BOM 模板列定义）

**官方规范（来源 C）**

| 字段 | 必需 | 说明 | 示例 |
|---|---|---|---|
| `Comment` | **是** | 器件型号、阻容值、精度、耐压等关键规格 | `100nF,±10% 50V X7R` |
| `Designator` | **是** | 位号；多个位号用**英文逗号或空格**分隔 | `C1,C2,C5` |
| `Footprint` | **是** | 封装名 | `0603`、`SOT-23`、`LQFP-48` |
| `嘉立创元件编号` | 推荐 | **编号优先级高于 Comment/Footprint**：编号与描述不一致时以编号为准 | `C14663` |
| `Description` | 推荐 | 类别/用途 | `贴片电阻` |
| `Quantity` | 推荐 | 须等于 Designator 中有效位号数 | `3` |
| `Pins` | 推荐 | 焊盘/引脚数 | `3` |
| `LibRef` | 可选 | EDA 库引用名 | — |

官方标准样例（原文）：

| Comment | Designator | Footprint | Quantity | 嘉立创元件编号 |
|---|---|---|---|---|
| 100nF ±10% 50V X7R | C1,C2,C5 | 0603 | 3 | C14663 |
| 10kΩ ±1% | R1-R4 | 0603 | 4 | |
| STM32F103C8T6 | U1 | LQFP-48 | 1 | |

最简 BOM（三列）：`Comment` / `Designator` / `Footprint`。

**格式硬约束（原文提取，可直接做成校验器规则）**

1. `Comment`：不同属性用空格分隔；阻容感必须带单位（`10kΩ`、`100nF`、`4.7uH`），**不要只写 `100`**；IC/连接器填完整型号含后缀（`MCP3204-BI/SL`，不能简写 `MCP3204`）；`LM324` 与 `LMV324` 不是同一器件。
2. `Footprint`：用标准封装名；同项目命名一致，不混英制/公制；封装名不得含人名/日期/版本号；**Footprint 不能替代型号**。
3. `Designator`：只用英文逗号/空格分隔（**禁用中文逗号、分号、竖线、冒号、波浪线**）；连续位号可用英文减号表范围（`R1-4`），前缀须一致且起始<结束；单个位号长度 **≤64 字符**；**不支持中文位号**；禁用 `@ # $ % ^ & { } [ ]` 等；**大小写不敏感**。
4. 不贴器件：**不应**留在 BOM 里；BOM 与坐标文件处理方式必须一致。
5. 备注列**不作为**匹配依据，正式下单用平台工艺字段/备注入口。

### 5.5 拼板与工艺边要求

已在 §4.2.5 给全。要点复述：

- 工艺边 **≥3 mm**；**要 SMT 则 5 mm**
- 光学点 Ø1 mm，中心到板边 **3.85 mm**；定位孔 Ø2 mm ×4，其一错开 ≥5 mm 防呆
- V 割：铜到板边 ≥0.4 mm，板厚 ≥0.6 mm，相邻 V 割线间距 3 mm（极限 2 mm），拼板 70–475 mm
- 邮票孔：孔径 0.5–0.8 mm，两孔距 0.2–0.3 mm，连接筋 ≥4 mm（邮票孔 ≥5 mm）
- 拼板间距 ≥2 mm（钢片补强 3 mm）

### 5.6 制造文件清单（Agent 需产出）

| # | 文件 | 格式 | 必备性 | 规范来源 |
|---|---|---|---|---|
| 1 | 各层 Gerber | Gerber X2（`.gbr`），`%TF.FileFunction` 标注层别 | 必需 | Ucamco rev 2026.05 |
| 2 | 钻孔文件 | Excellon / XNC（`.drl`） | 必需 | Ucamco XNC rev 2021.11 |
| 3 | 板框/外形层 | Gerber（单独一层，层别唯一） | 必需 | A（AD 扫雷条目明确要求外形层唯一） |
| 4 | Gerber Job | `.gbrjob` | 可选（推荐） | Ucamco Job rev 2020.08 |
| 5 | BOM | `.csv`（Comment/Designator/Footprint/嘉立创元件编号） | 必需（SMT） | C |
| 6 | 坐标文件 CPL | `.csv`（Designator/Mid X/Mid Y/Layer/Rotation） | 必需（SMT） | C |
| 7 | 拼板图 / 工艺边 | 随 Gerber 一起 | 可选（可由工厂代拼） | A |
| 8 | 阻抗说明 | 备注/叠层图 | 条件必需（做阻抗时） | A, B |

---

## 6. 下单 / 报价接口是否存在公开 API

### 6.1 ❌ JLCPCB（海外）—— 无公开接口

实测以下路径均不存在：

| 尝试 | 方法 | 结果 |
|---|---|---|
| `/api/overseas-pcb-order/v1/shoppingCart/pcb/calculatePrice` | POST | **404**（0 字节） |
| `/api/overseas-pcb-order/v1/order/price` | POST | **404** |
| `/api/overseas-pcb-order/v1/shoppingCart/smtGood/getSmtComponentDetail?componentCode=C8734` | GET | **404** |
| `/api/overseas-pcb-order/v1/shoppingCart/smtGood/getSmtComponentDetailList` | GET | **404** |
| `/api/v1/price/pcb` | GET | **404** |
| `/api/pcb/quote` | GET | **404** |
| `/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList` | **GET** | **405 Method Not Allowed**（仅 POST 可用） |

**结论：JLCPCB 无公开下单/报价 API。** 唯一可用的是**器件库查询**（`selectSmtComponentList`），它不含板费报价。

### 6.2 🟡 LCSC —— 有下单 API，但需 partner key

`POST https://ips.lcsc.com/rest/wmsc2agent/submit/order`

请求体（官方原文）：

```json
{ "key": "string", "nonce": "string", "ordernum": "string",
  "pros": [ {"Pro": "C2653", "Qty": "5"}, {"Pro": "C175459", "Qty": "80"} ],
  "signature": "string", "timestamp": "string" }
```

配套：`GET /rest/wmsc2agent/select/order/page`（查订单，orderCodes/poOrderCodes 各最多 10 个）、`POST /rest/wmsc2agent/get/shipment`（查物流方式，入参 `countryCode`/`state`/`pros`）。

**但这是「买料」下单，不是「PCB 打样/贴片」报价。** 且需 key。实测无 key → `code:424`。

### 6.3 ❌ 嘉立创（中国，jlc.com）—— 无公开接口

`https://www.jlc.com/api/portal/process/capability` → **404**。
嘉立创官网**未见任何面向第三方的下单/报价 API 文档页**；其「开放平台」入口（页脚有 `开放平台`）指向的是账号/生态接入，非 PCB 报价 API。

**结论：无公开接口（未确认是否存在需商务签约的私有接口）。**

---

## 7. 「可以自动化的部分」vs「必须人工/官方接口的部分」

### ✅ 可以完全自动化（匿名、实测通过）

| 能力 | 依赖接口 | 备注 |
|---|---|---|
| 关键词搜器件（型号 / 厂牌 / 分类词） | `easyeda.com/api/eda/product/list` | 英文/型号有效，中文无效 |
| 拿价格阶梯（零售口径） | 同上 `productList[].price` | `[起订量, 单价, 单价]` |
| 拿库存 / 封装 / 厂牌 / RoHS | 同上 | — |
| 分面筛选（封装/分类/厂牌枚举） | 同上 `result.paramList` | 可直接做收窄 |
| C 码 → uuid 批量映射 | `POST easyeda.com/api/components/searchByNumbers` | 一次多码 |
| 拿 SYMBOL 几何定义 | `/api/products/{C}/components` → `dataStr.shape` | EasyEDA 私有矢量文本格式 |
| 拿 FOOTPRINT 几何定义 | 同上 → `packageDetail.dataStr.shape` | 含焊盘/丝印/开窗 |
| 拿封装名 | `packageDetail.title` / `c_para.package` | — |
| 拿 MOQ / 步长 / 中国站价格库存 | `result.lcsc.*` / `result.szlcsc.*` | — |
| 拿结构化参数键值 | JLCPCB `attributes[]` | 选型比对核心 |
| 拿数据手册 PDF | JLCPCB `dataManualUrl` | 直链 |
| **判基础库/扩展库** | `c_para["JLCPCB Part Class"]` 或 `componentLibraryType` | 两套判据 |
| **判是否可贴片** | `result.SMT` / `jlcOnSale` / `assemblyComponentFlag` | — |
| 拿贴片价格阶梯 + 整盘数 + 损耗数 | JLCPCB `componentPrices` / `encapsulationNumber` / `lossNumber` | 算 BOM 成本必用 |
| 找替代料 | JLCPCB `componentAlternativesCode` / `replaceUrlSuffix` | 缺料兜底 |
| 拿 3D（OBJ/STEP） | `modules.easyeda.com/3dmodel/{step}`、`.../qAxj6KHrDKw4blvCG8QJPs7Y/{step}` | 匿名 |
| 拿 SVG 预览 | `/api/products/{C}/svgs` | 匿名 |
| **DFM 规则库构建** | 抓 `jlc.com/portal/vtechnology.html`（129 行）+ `jlcpcb.com/capabilities/pcb-capabilities`（69 行） | 纯 HTML 表格，可解析 |
| **DFM 规则判定** | 离线规则引擎 | 见下方注意 |
| BOM / CPL 生成与自检 | 按 §5.3 / §5.4 列定义 + 硬约束 | 校验器可 100% 自动化 |
| Gerber X2 / Excellon 生成 | 自研或调用 KiCad `pcbnew` / `gerbv` | 规范公开 PDF |

### 🟡 需要官方接口 / 商务申请

| 能力 | 卡点 |
|---|---|
| LCSC 正式搜索 API（精确 `match_type=exact`、多币种） | 需邮件申请 key（营业执照）+ `sha1` 签名 |
| LCSC 下单 / 查单 / 查物流 | 同上 |
| EasyEDA Pro `api/v2/*`（device 层数据） | 需登录态 |

### ⛔ 必须人工 / 官方渠道（无程序化路径）

| 能力 | 原因 |
|---|---|
| **PCB 打样报价（板费/工程费/加急费）** | JLCPCB、嘉立创均**无公开报价 API**；只能走官网交互式下单页。**注意**：器件价可算，**板费不可算** → BOM 成本能自动化，**整机成本不能**。 |
| **SMT 上料费 / 钢网费 / 工程费** | 无公开接口，且与「基础库/扩展库」数量、拼板方式、贴片点数强相关，规则未公开文档化。**未确认**计费公式。 |
| **订单状态 / 物流跟踪** | 无公开接口 |
| **Gerber 文件的工厂端 DFM 审核结果** | 嘉立创 DFM 是客户端软件（`https://www.jlc-dfm.com`）+ 下单后人工工程审核，无 API |
| **阻抗叠层方案的最终确认** | 官方提供阻抗计算器（`https://jlcpcb.com/impedance`）但无 API；实际叠层由工程按工厂能力调整 |
| **特殊工艺（盲槽/背钻/沉孔/包边/半孔）的可做性** | 有参数门槛可自动预判，但**是否接单仍需人工评审** |
| **拼板代拼** | 嘉立创提供「第三方拼版」服务（工程师代拼），无 API |
| **LCSC 中文关键词检索** | `eda/product/list` 对中文返回 `total:0`；需自建中英映射表 |

### 规则引擎实现要点（DFM 可程序化判定的前提）

1. **规则是条件式的，不是单阈值**。最小线宽/线距随 `(层数, 铜厚oz)` 二维变化，共 8 档；阻焊桥随 `(铜厚, 油墨颜色)` 变化。规则表必须做成 `(条件) → (推荐值, 极限值)` 的查找，而非常量。
2. **中国站与海外站口径不同**，必须绑定下单站点：层数 1–64 vs 1–32、板厚 0.4–4.8 vs 0.4–4.5、BGA 焊盘 0.25 vs 0.20 mm。
3. **「推荐值」与「极限值」的语义是「加价/风险」而非「能不能做」**。极限值通常标注「非常规！费用高请慎用」，Agent 应默认用推荐值，仅在无解时降级到极限值并标注加价。
4. **工艺边 3 mm vs SMT 5 mm** 必须按是否贴片分叉。
5. **单位统一 mm**，官方同时给 mil，换算 1 mil = 0.0254 mm（4 mil = 0.1016 mm，官方取整写作 0.10 mm）。

---

## 附录 A：本次调研的可复现实测命令合集

```bash
# ── 1) easyeda 搜索（匿名）─────────────────────────────
curl -sS --ssl-no-revoke -m 30 \
  "https://easyeda.com/api/eda/product/list?keyword=STM32F103C8T6&currentPage=1&pageSize=25"

# ── 2) easyeda 器件详情（符号+封装+MOQ+基础库标记，匿名）──
curl -sS --ssl-no-revoke -m 30 \
  "https://easyeda.com/api/products/C8734/components?version=6.4.19.5"

# ── 3) C 码 → uuid / step（匿名，form-urlencoded 里放 JSON 数组）──
curl -sS --ssl-no-revoke -m 25 \
  -H "Content-Type: application/x-www-form-urlencoded; charset=UTF-8" \
  -H "Referer: https://easyeda.com/" \
  --data-urlencode 'numbers=["C8734","C25744"]' \
  "https://easyeda.com/api/components/searchByNumbers"

# ── 4) 预渲染 SVG（匿名）──────────────────────────────
curl -sS --ssl-no-revoke -m 30 "https://easyeda.com/api/products/C8734/svgs"

# ── 5) 3D 模型 OBJ / STEP（匿名，用 step 字段）──────────
curl -sS --ssl-no-revoke -m 60 \
  "https://modules.easyeda.com/3dmodel/a4b96ad857dc48c08dab3d0efdf20aec" -o p.obj
curl -sS --ssl-no-revoke -m 60 \
  "https://modules.easyeda.com/qAxj6KHrDKw4blvCG8QJPs7Y/a4b96ad857dc48c08dab3d0efdf20aec" -o p.step

# ── 6) JLCPCB SMT 器件库（匿名，必须 POST）──────────────
curl -sS --ssl-no-revoke -m 30 -H 'Content-Type: application/json' -X POST \
  -d '{"keyword":"STM32F103C8T6","currentPage":1,"pageSize":25}' \
  "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList"

# ── 7) 基础库全量计数（351）───────────────────────────
curl -sS --ssl-no-revoke -m 30 -H 'Content-Type: application/json' -X POST \
  -d '{"keyword":"","currentPage":1,"pageSize":1,"componentLibraryType":"base"}' \
  "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList"
grep -o '"total":[0-9]*'                       # → "total":351

# ── 8) LCSC 官方 API（无 key，验证路径有效）────────────
curl -sS --ssl-no-revoke -m 25 \
  "https://ips.lcsc.com/rest/wmsc2agent/search/product?keyword=C8734"
# → {"success":false,"code":424,"message":"Key Is Required .","result":null}

# ── 9) 工艺能力表抓取 ────────────────────────────────
curl -sS --ssl-no-revoke -m 40 "https://www.jlc.com/portal/vtechnology.html"     -o vtech.html   # 129 行
curl -sS --ssl-no-revoke -m 40 "https://jlcpcb.com/capabilities/pcb-capabilities" -o jlc_caps.html # 69 行

# ── 10) BOM/坐标规范页 ───────────────────────────────
curl -sSL --ssl-no-revoke -m 40 "https://jlc.com/portal/server_guide_48022.html" -o bom_spec.html

# ── 11) easyeda2kicad 数据路径（不经 GitHub）────────────
curl -sS --ssl-no-revoke -m 30 "https://pypi.org/pypi/easyeda2kicad/json" -o e2k.json
# 取 urls[].url 下载 wheel → tar -xf → grep easyeda_api.py
```

## 附录 B：失败/受阻清单（如实记录）

| 目标 | 结果 | 原因 |
|---|---|---|
| `wmsc.lcsc.com/wmsc/search/global` | 200 + `code:404` | 网关签名校验，非公开 |
| `wmsc.lcsc.com/ftps/wm/search/global` | **403** HTML | CloudFront/WAF 拦截 |
| `www.lcsc.com/api/global/additional/search` | **302** → HTML | 路由到 Nuxt SSR 页面 |
| `www.szlcsc.com/api/search/global` | 200 + `code:403` | 「非法ACL-URL请求，禁止访问」，服务端白名单 |
| `item.szlcsc.com/api/product/detail` | 200 + `code:403` | 同上 |
| `easyeda.com/api/products/search` | **404** | 路径不存在 |
| `easyeda.com/api/components/search?wd=` | **404** | 路径不存在 |
| `easyeda.com/api/eda/product/detail` | **404** | 路径不存在 |
| `easyeda.com/api/eda/product/list`（不带 `keyword`） | 200 + `resultCode:0004` | 参数缺失 |
| `easyeda.com/api/eda/product/list?wd=` | 200 + `resultCode:0004` | 参数名错误（应为 `keyword`） |
| `easyeda.com/api/eda/product/list?keyword=电阻` | 200，`total:0` | 不支持中文检索 |
| `pro.easyeda.com/api/v2/components/{uuid}` | 200 + `Component not found` | 需 auth |
| `modules.easyeda.com/3dmodel/{uuid}` | **404 NoSuchKey** | 必须用 `step` 字段，不是 `uuid` |
| JLCPCB 各报价/下单路径 | **404 / 405** | 无公开接口 |
| `jlc.com` 旧路径（`/portal/app/...`、`/portal/processCapability.html`） | **404** | 路径已变更 |
| `jlc.com/portal/server_guide_*`（不带 `-L`） | **301** | 需跟随重定向到 `www.jlc.com` |
| `www.lcsc.com/docs/openapi/swagger.json` 等 | **404** | spec 由前端运行时另行请求，未托管在此路径 |
| PyPI wheel 解包 | 首次 `unzip` 失败（rc=127） | 本机无 `unzip`，改用 `tar -xf`（Windows 10+ bsdtar 支持 zip） |

---

## 附录 C：仍需确认的项（明确标「未确认」）

1. **`libraryUuid` 字段**：EasyEDA 响应中不存在该字段名；`puuid` 是否等价 **未确认**。但重建符号/封装不需要它。
2. **LCSC 分页上限**：文档一处写「每页最多 30 个」、参数表写 `page_size` 默认 100，**实际上限未确认**（无 key 测不了）。
3. **嘉立创 Gerber 版本强制要求**：是否必须 X2、是否接受 X1，**未确认**。
4. **Excellon 具体约定**：单位、零抑制、是否必须 XNC，**未确认**。
5. **SMT 上料费/工程费计费公式**：未公开，**未确认**。
6. **嘉立创是否存在需签约的私有下单 API**：**未确认**（官网无公开文档）。
7. **`easyeda.com` 长期限流策略**：12 次连发无异常，但阈值 **未确认**；生产使用建议 ≥1 s 间隔 + 本地缓存。
8. **EasyEDA Symbol 文本格式（`dataStr.shape`）的官方语法文档**：**未确认存在**；实际以 `easyeda2kicad` 的 `parameters_easyeda.py` / `easyeda_importer.py` 为参考实现。
9. **中国站 vs 海外站库存/价格同步策略**：C8734 实测海外 206,519 / 中国 20,212，差异是分区库存还是口径差异 **未确认**。
