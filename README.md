# 无线扭矩工具的标定谱与装配返修接续

本地台架供扭矩波形与工具标定联调。现场参数、端口列表和合成来件在 `fixtures/station.json`。通信与控制见 [设备通讯](docs/device.md)。

使用 Node.js 22.14.0，项目没有第三方依赖。`npm test` 运行台架测试。`npm run bench` 启动终端并输出地址。用 Ctrl+C 结束。现场控制端可注入新来件。

## 实时接入与装配返修服务

`src/` 是班长侧服务：与模拟枪、实体定位器、机械夹具和领用端联机，录入工单并给出可查的装配放行凭据。

- `src/link.mjs` — 设备长连接：自动重连、代次（boot）跟踪、按 position 补齐历史；补到的重复最终报文按 `gun|boot|cycle` 去重，不再消耗新螺位。
- `src/service.mjs` — 领域核心：工单与工具配置、定位/拧紧/夹具/封口来件、每次作业保留实际工位、工具世代、批次号、目标和观测时间；旧枪末值只作存疑归属并列出卷入相邻孔的复验点；超次数铝件只许换新试样；拆装后旧曲线仅解释永久变形；夹具争用排程、换件封存、客户领取视图、断连评审与合壳判定。
- `src/server.mjs` — JSON 行 API（create-order / release / rework / pickup / trial / swap / percussion / disassemble / close-decision / review / reception / status）。

运行：先 `npm run bench` 记下输出的地址存入 `addr.json`，再 `npm run service -- addr.json`，服务打印自身端口供班长与领用端连接。
