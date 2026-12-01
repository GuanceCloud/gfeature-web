# GFeature Web 遥测 Demo

## 本地验证 OpenTelemetry 和 RUM Action

使用 Node.js 20.6+ 和 Python 3，从仓库根目录运行：

```sh
npm ci
npm run demo:telemetry
python3 -m http.server 8000 --bind 127.0.0.1
```

打开 [本地 Demo](http://127.0.0.1:8000/telemetry-demo/)。页面使用内置快照，无需启动配置中心，也无需观测云账号。打开浏览器开发者工具的 Console，按下表验证。

| 操作 | 预期结果 |
| --- | --- |
| 打开页面 | 页面显示「新版结账」，两次求值的 variant 都是 `on`。RUM adapter 对同一上下文、revision、flag 和 variant 去重，页面显示两条 `gfeature_flag_evaluation` 和一条 `gfeature_flag_exposure`。 |
| 查看 Console | 两次求值分别产生 `gfeature.evaluate` span。约两秒后展开指标日志的 `dataPoints`，可查看 `gfeature.evaluations` 和 `gfeature.evaluation.duration`。 |
| 点击「模拟结账完成」 | 页面追加一条 `gfeature_tracking`，其中 `gfeature_event_name` 为 `checkout_completed`，附带允许上报的 `currency` 和 `featureVariant`。下一个导出周期在 Console 可看到 `gfeature.tracking.events`。 |

## 将 RUM Action 发送到自己的观测云应用

1. 打开观测云「用户访问监测 → 应用列表 → 新建应用 → Web」，从该应用的公网接入配置复制 `applicationId`、`site` 和浏览器 `clientToken`。 [Web 应用接入](https://docs.guance.com/real-user-monitoring/web/app-access/)
2. 在 [main.ts](./main.ts) 的 `rumConfig` 填入这三个值。保持 HTTP 服务运行，在另一个终端的 SDK 根目录重新执行 `npm run demo:telemetry`。
3. 刷新页面并点击「模拟结账完成」。在观测云打开对应 Web 应用的 Action 查看器，将时间范围设为最近几分钟。先筛选 `gfeature_flag_exposure`，查看 `gfeature_flag_key=checkout.v2` 和 `gfeature_variant=on`。再筛选 `gfeature_tracking`，查看 `gfeature_event_name=checkout_completed`。

页面上的 Action 日志表示 GFeature 已执行 adapter 回调。用观测云查看器确认是否成功入库。若应用里没有数据，先检查浏览器 Network 是否向配置的 RUM 站点发出了成功的请求，再检查应用 ID、站点、浏览器 Client Token 和会话采样。 [Web RUM 排查](https://docs.guance.com/real-user-monitoring/web/faq/)

## 在业务应用中接入

在业务应用的浏览器入口初始化观测云 RUM SDK，将 RUM client 传给 `GFeatureWebProvider`，即可在 RUM 中查看每次 Flag 读取、去重曝光以及支付归属的变体。Demo 中的 OpenTelemetry 配置用于在 Console 查看指标和链路。 [Web RUM 接入](../README.md#observability-cloud-rum)
