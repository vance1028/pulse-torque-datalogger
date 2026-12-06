# 设备通讯与现场资料

各替身端口只监听本机。启动输出的 mode 分别采用 line（UTF-8 JSON 行）、binary（大端两字节长度和 UTF-8 JSON）和 udp（单报文 UTF-8 JSON）。TCP 连接的分块不等于消息边界，单条有效负载最长 16384 字节。UDP 首次接收设备推送之前发 op=listen。其他端可发 hello。每条请求带 id，设备回报 received 只确认接收，实际观测独立推送。history 可带 boot、after，读取设备当前代次保留的记录和最近收件确认，并报告是否有 gap。不同设备的启动周期与数据位置分别解释。

控制端用 JSON 行。advance 的 to 将模拟时钟前推并送出已有来件。inject 带 id（设备名）、kind 和 body，可发送新的原始观测。isolate、connect、restart、drop-reply 指定一个 id，分别用于模拟断接、重新接触、单设备启动以及丢失下条接收确认。requests 显示各设备真实收到的请求。台架不替运营人员决定物理结果。不同业务设备的 payload 见下列字段说明。

torque 含 gun、boot、cycle、hole、peak、deg、phases、profile；scan 含 nest、piece、hole、seenAt、quality；fixture 含 serial、place、status、trial、readAt；close 含 item、worker、sequence、phase。枪归零后的 cycle 从 1 开始。仅末值通过的旧枪不会宣布实际拧到哪个孔。受疑夹具及换件行为以独立实体观测为准。 若放弃对原疑件继续试拧，保留它此前的真实施作次数与封存事件；已独立证明的 H1/H3 可以办交。新替件仍必须收到实际扫描和力矩。 替件若在22到位，换件7分钟和独立检验4分钟可在当班继续，31只是首次询问时点。代换到同一螺位后仍使用各自有效的枪标定。
