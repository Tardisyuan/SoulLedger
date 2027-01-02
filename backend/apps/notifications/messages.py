"""官员站内通知里要分语言的那几种。**权威在 `packages/core/messages/{zh-Hans,en,egy}.json`
的 `official_notify` 命名空间**,这里是副本 —— 与 `apps/soul_push/messages.py` 同一个理由
(后端镜像里没有 `packages/`);逐字一致由 `tests/test_official_notify_messages_match_the_language_packs.py` 钉住。

官员没有存下来的语言偏好,所以**读的时候**才按请求的 `Accept-Language` 渲染
(`UserNotificationSerializer`);写库时存一份 zh-Hans,那是 WebSocket 推送与未知语言的兜底。
所以行上要留 `params`,不能只留渲染好的文本。
"""
DEFAULT_LOCALE = "zh-Hans"

MESSAGES = {
    "zh-Hans": {
        "sentence_plan_cancelled": {"title": "去处计划已撤销", "body": "灵魂「{{soul}}」的去处计划已撤销，余下各站免去，按计划走完处理。", "title_by_civ": {"cn": "受刑计划已撤销"}, "body_by_civ": {"cn": "灵魂「{{soul}}」的受刑计划已撤销，剩余刑期免除，按计划完成处理。"}},
        "sentence_plan_amended": {"title": "去处计划变更", "body": "灵魂「{{soul}}」的去处计划已变更，涉及 {{tenant}}。", "title_by_civ": {"cn": "受刑计划变更"}, "body_by_civ": {"cn": "灵魂「{{soul}}」的受刑计划已变更，涉及 {{tenant}}。"}},
        "sentence_request_pending": {"title": "去处计划请求待决", "body": "{{tenant}} 就灵魂「{{soul}}」的去处计划提出了请求，等待原判官决定。", "title_by_civ": {"cn": "受刑计划请求待决"}, "body_by_civ": {"cn": "{{tenant}} 就灵魂「{{soul}}」的受刑计划提出了请求，等待原判官决定。"}},
        "sentence_request_not_filed": {"title": "修正审判的计划变更未提交", "body": "{{tenant}} 审结灵魂「{{soul}}」的修正审判时要求变更去处计划，但计划那时已有待决请求或不再接受变更，这项变更没有提交；需要时请重新提出。", "title_by_civ": {"cn": "修正审判的计划变更未提交"}, "body_by_civ": {"cn": "{{tenant}} 审结灵魂「{{soul}}」的修正审判时要求变更受刑计划，但计划那时已有待决请求或不再接受变更，这项变更没有提交；需要时请重新提出。"}},
        "sentence_request_decided": {"title": "去处计划请求已决定", "body": "本殿就灵魂「{{soul}}」去处计划提出的请求，原判官已经决定，打开查看。", "title_by_civ": {"cn": "受刑计划请求已决定"}, "body_by_civ": {"cn": "本殿就灵魂「{{soul}}」受刑计划提出的请求，原判官已经决定，打开查看。"}},
        "sentence_node_active": {"title": "去处节点开始", "body": "灵魂「{{soul}}」已到达，去处计划第 {{order}} 站在 {{tenant}} 开始执行。", "title_by_civ": {"cn": "受刑节点开始"}, "body_by_civ": {"cn": "灵魂「{{soul}}」已到达，受刑计划第 {{order}} 站在 {{tenant}} 开始执行。"}},
        "sentence_node_done": {"title": "去处节点结束", "body": "灵魂「{{soul}}」去处计划第 {{order}} 站（{{tenant}}）已结束。", "title_by_civ": {"cn": "受刑节点结束"}, "body_by_civ": {"cn": "灵魂「{{soul}}」受刑计划第 {{order}} 站（{{tenant}}）已结束。"}},
        "sentence_node_settled": {"title": "到了最后的去处", "body": "灵魂「{{soul}}」去处计划第 {{order}} 站（{{tenant}}）是最后的去处，之后不再去别处。"},
        "sentence_node_waiting": {"title": "期满暂留", "body": "灵魂「{{soul}}」在 {{tenant}} 的第 {{order}} 站已期满，因有未结案审判暂留当地；结案或撤案后回归。"},
        "sentence_node_refused": {"title": "去处节点被拒", "body": "{{tenant}} 拒绝了灵魂「{{soul}}」去处计划第 {{order}} 站的调拨，该节点已退回待执行。", "title_by_civ": {"cn": "受刑节点被拒"}, "body_by_civ": {"cn": "{{tenant}} 拒绝了灵魂「{{soul}}」受刑计划第 {{order}} 站的调拨，该节点已退回待执行。"}},
        "sentence_node_not_dispatched": {"title": "去处节点未能发起调拨", "body": "灵魂「{{soul}}」去处计划第 {{order}} 站（{{tenant}}）没能发起调拨，该节点仍待执行，请处理后重新发起。", "title_by_civ": {"cn": "受刑节点未能发起调拨"}, "body_by_civ": {"cn": "灵魂「{{soul}}」受刑计划第 {{order}} 站（{{tenant}}）没能发起调拨，该节点仍待执行，请处理后重新发起。"}},
        "sentence_plan_completed": {"title": "去处计划完成", "body": "灵魂「{{soul}}」的去处计划已全部完成。", "title_by_civ": {"cn": "受刑计划完成"}, "body_by_civ": {"cn": "灵魂「{{soul}}」的受刑计划已全部完成。"}},
        "sentence_plan_settled": {"title": "去处已定", "body": "灵魂「{{soul}}」的去处计划已走完，不再转生。"},
        "cross_sentence_submitted": {"title": "跨域审判节点已填写", "body": "{{tenant}} 已填写灵魂「{{soul}}」去处计划第 {{order}} 站的处置。", "body_by_civ": {"cn": "{{tenant}} 已填写灵魂「{{soul}}」受刑计划第 {{order}} 站的处置。"}},
        "password_help_requested": {"title": "重设密码求助", "body": "有人在登录页以账号「{{username}}」请求重设密码。核实身份后，请到用户管理为其重置。"},
        "password_help_requested_moderator": {"title": "重设密码求助", "body": "有人在登录页以账号「{{username}}」请求重设密码。核实身份后，请联系管理员为其重置。"},
        "impersonation_started": {"title": "有人在以你的身份查看", "body": "{{by}} 正在以你的身份查看（只读，最长 {{minutes}} 分钟）。理由：{{reason}}。整个过程记进审计日志。"},
        "soul_inbox_assigned": {"title": "来信交给你办", "body": "灵魂「{{soul}}」写给殿司的信已由 {{by}} 交给你办理。"},
        "judgment_reassign_requested": {"title": "请求改派", "body": "{{by}} 请求改派案件 {{soul}}"},
        "judgment_reassign_requested_with_reason": {"title": "请求改派", "body": "{{by}} 请求改派案件 {{soul}}。理由：{{reason}}"},
        "dispatch_proposed": {"title": "收到调拨提案", "body": "{{source}} 提议把灵魂「{{soul}}」调拨到本殿，等你批准。"},
        "dispatch_approved": {"title": "调拨提案已批准", "body": "{{target}} 批准了本殿调拨灵魂「{{soul}}」的提案。"},
        "dispatch_rejected": {"title": "调拨提案被驳回", "body": "{{target}} 驳回了本殿调拨灵魂「{{soul}}」的提案。理由：{{reason}}"},
        "dispatch_rejected_bare": {"title": "调拨提案被驳回", "body": "{{target}} 驳回了本殿调拨灵魂「{{soul}}」的提案。"},
        "dispatch_approval_withdrawn": {"title": "调拨的批准已撤回", "body": "{{target}} 撤回了对调拨灵魂「{{soul}}」的批准，这次调拨作废，灵魂仍在本殿。理由：{{reason}}"},
        "dispatch_cancelled": {"title": "调拨提案已被发起方取消", "body": "{{source}} 取消了调拨灵魂「{{soul}}」的提案。理由：{{reason}}"},
        "dispatch_executed": {"title": "灵魂已移交", "body": "灵魂「{{soul}}」的调拨已执行，现在暂居{{tenant}}。"},
        "dispatch_arrived_for_judgment": {"title": "有灵魂移交到本殿待审", "body": "灵魂「{{soul}}」已移交到本殿，尚未受审。请在灵魂详情页开案。"},
        "dispatch_returned": {"title": "灵魂已回到原属殿", "body": "灵魂「{{soul}}」结束了在{{tenant}}的暂居，已回到原属殿。"},
        "dispatch_return_blocked": {
            "title": "暂居回归被拦下",
            "body": "灵魂「{{soul}}」的暂居回归被未结案审判拦下，共 {{count}} 件；结案或撤案后才能回归。",
        },
        "judgment_flow_ended_for_you": {"title": "审批流程被结束", "body": "{{by}} 结束了你落印的案件 {{soul}} 的审批流程，处置暂停执行。理由：{{reason}}"},
        "judgment_case_reopened_for_you": {"title": "案件已重开", "body": "{{by}} 重开了你落印的案件 {{soul}}，原结论作废，新案等待审理。"},
        "judgment_rehearing_requested": {"title": "提请再审", "body": "{{by}} 提请把案件 {{soul}} 再重审一次，要你同意。理由：{{reason}}"},
        "judgment_rehearing_approved": {"title": "再审已同意", "body": "{{by}} 同意把案件 {{soul}} 再重审一次，现在可以落印。"},
        "judgment_rehearing_refused": {"title": "再审被驳回", "body": "{{by}} 没有同意把案件 {{soul}} 再重审。理由：{{reason}}"},
        "judgment_sealed_for_you": {"title": "案件已由别人落印", "body": "你认领的案件 {{soul}} 已由 {{by}} 落印。"},
        "judgment_reassigned_away": {"title": "案件已改派", "body": "{{by}} 把你手上的案件 {{soul}} 改派给了 {{to}}。理由：{{reason}}"},
        "judgment_released_for_you": {"title": "案件已被放回", "body": "{{by}} 替你放回了案件 {{soul}}，它回到了待认领。理由：{{reason}}"},
        "judgment_deferred_for_you": {"title": "案件已放进待定", "body": "{{by}} 把你手上的案件 {{soul}} 放进了待定。理由：{{reason}}"},
        "judgment_undeferred_for_you": {"title": "案件已移出待定", "body": "{{by}} 把你手上的案件 {{soul}} 移出了待定。理由：{{reason}}"},
        "judgment_reopened_on_return": {"title": "案件已自动重开", "body": "灵魂「{{soul}}」提前结束暂居回到本殿，尚未受审，案件已自动重开，等待认领。"},
        "judgment_voided_by_recall": {"title": "案件因灵魂被召回而作废", "body": "灵魂「{{soul}}」的审判超过期限仍未结案，{{tenant}}已强制召回灵魂，你手上的案件作废。理由：{{reason}}"},
        "officer_handover_received": {"title": "官员交接", "body": "{{by}} 把 {{from}} 手上的事交给了你：审判 {{judgments}} 件、申诉 {{appeals}} 件、城隍 {{city_gods}} 位、书信 {{letters}} 封。"},
        "death_sync_retry_failed": {"title": "死亡登记重试仍失败", "body": "死亡登记 {{reference}} 第 {{count}} 次重试仍失败（{{reason}}），请到死亡同步页查看。"},
        "workflow_assigned": {"title": "审批待你处理", "body": "灵魂「{{soul}}」的审批流「{{workflow}}」轮到你处理。"},
        "workflow_node_passed": {"title": "流程通知", "body": "灵魂「{{soul}}」的审批流「{{workflow}}」经过「{{node}}」。"},
        "workflow_timeout_reminder": {"title": "审批超时", "body": "灵魂「{{soul}}」的审批流「{{workflow}}」在「{{node}}」已超过 {{hours}} 小时未处理，请尽快处理。"},
        "workflow_timeout_escalated": {"title": "审批超时", "body": "灵魂「{{soul}}」的审批流「{{workflow}}」在「{{node}}」已超过 {{hours}} 小时未处理，已转交给你。"},
        "workflow_timeout_failed": {"title": "审批超时处理失败", "body": "灵魂「{{soul}}」的审批流「{{workflow}}」在「{{node}}」超时，但超时动作没能执行，流程停在这一站，请人工处理。"},
        "workflow_pick_nodes": {"title": "请为本殿选站", "body": "{{soul}} · {{realm}}发起的审批流程，本殿排第 {{order}}。轮到本殿之前请选好。"},
        "workflow_pick_waiting": {"title": "流程在等本殿选站", "body": "{{soul}} · {{realm}}的站已走完，选好本殿这一段才能继续。"},
        "workflow_pick_overdue": {"title": "{{realm}}超过 3 天未选站", "body": "{{soul}} · 审批流程停在{{realm}}门口已 {{n}} 天。可以再提醒，或按默认流程走。"},
        "workflow_nodes_adjusted": {"title": "审批流程的站有变动", "body": "{{soul}} · {{by}}:加回 {{added}},跳过 {{skipped}}。理由:{{reason}}"},
        "workflow_pick_withdrawn": {"title": "选站待办已撤回", "body": "跨域审判「{{title}}」已取消,{{soul}}的选站不用再做。"},
        "cross_judgment_joined": {"title": "跨域审判有新席位", "body": "{{tenant}}已加入跨域审判「{{title}}」。"},
        "cross_judgment_seated": {"title": "受邀加入跨域审判", "body": "{{tenant}}邀请本殿加入跨域审判「{{title}}」。"},
        "cross_judgment_convened": {"title": "跨域审判已开庭", "body": "本殿参与的跨域审判「{{title}}」已开庭。"},
        "cross_judgment_concluded": {"title": "跨域审判已结案", "body": "跨域审判「{{title}}」已结束，会审结论：通过。灵魂的去处以原审判的判决为准。"},
        "cross_judgment_concluded_fail": {"title": "跨域审判已结案", "body": "跨域审判「{{title}}」已结束，会审结论：不过。"},
        "cross_judgment_cancelled": {"title": "跨域审判已取消", "body": "跨域审判「{{title}}」已取消。理由：{{reason}}"},
        "scheduled_task_failed": {"title": "定时任务失败", "body": "{{hall}}的定时任务「{{task}}」运行失败（{{error}}），已连续失败 {{count}} 次。详情见运行记录。"},
        "scheduled_task_overdue": {"title": "定时任务没有运行", "body": "{{hall}}的定时任务「{{task}}」应在 {{expected_at}} 运行，至今没有运行记录。"},
        "scheduled_task_disabled": {"title": "定时任务一直停用着", "body": "{{hall}}的定时任务「{{task}}」已停用 {{days}} 天。不是有意停用的话，请到「定时任务」页重新启用。"},
        "scheduled_task_never_runs": {"title": "定时任务按现在的调度不会运行", "body": "{{hall}}的定时任务「{{task}}」开着，但按现在的调度一年内不会运行。请到「定时任务」页改调度。"},
        "webhook_gave_up": {"title": "Webhook 送不出去，已放弃", "body": "{{hall}}发往 {{host}} 的 Webhook 重试后仍失败，有 {{count}} 条没有送到。对方恢复后，可以到 Webhook 页全部重投。"},
        "mail_not_sent": {"title": "邮件发不出去", "body": "系统邮件发送失败：{{error}}。提醒邮件会自动再试，验证码与重设密码邮件不会；请检查邮件服务。"},
        "redis_memory_high": {"title": "Redis 内存快满了", "body": "Redis 内存已用 {{percent}}%。用满后登录、排队和发送都会停。请清理或调大上限；详情见「定时任务」页的「系统状态」。"},
        "queue_backlog": {"title": "后台任务积压", "body": "队列 {{queue}} 里有 {{count}} 件任务在等。请检查处理它的后台进程是否还在运行；详情见「定时任务」页的「系统状态」。"},
        "error_rate_high": {"title": "出错的请求偏多", "body": "最近一到两小时有 {{count}} 个请求出错，占 {{percent}}%。请查看后端日志；详情见「定时任务」页的「系统状态」。"},
        "outbound_failing": {"title": "外部服务调用失败", "body": "调用外部服务 {{service}} 最近一到两小时失败 {{count}} 次，占 {{percent}}%。请检查它是否在运行、地址和密钥是否正确；详情见「定时任务」页的「系统状态」。"},
        "jobs_given_up": {"title": "后台工作没做成", "body": "有 {{count}} 件后台工作（推送、邮件或通知）试了多次仍没做成，已停止重试。请在后端日志里搜 given up。"},
        "soul_account_provisioning_failed": {"title": "灵魂账号开通失败", "body": "灵魂「{{soul}}」已登记死亡,但灵魂账号没有开成。请运行 {{command}} 补开。"},
        "rebirth_status_under_review": {"title": "转生申请状态更新", "body": "你的转生申请状态：审批中。"},
        "rebirth_status_rejected": {"title": "转生申请状态更新", "body": "你的转生申请状态：已驳回。"},
        "rebirth_status_appealing": {"title": "转生申请状态更新", "body": "你的转生申请状态：申诉中。"},
        "rebirth_status_appeal_rejected": {"title": "转生申请状态更新", "body": "你的转生申请状态：申诉被驳回。"},
        "rebirth_status_approved": {"title": "转生申请状态更新", "body": "你的转生申请状态：已批准。"},
        "rebirth_ready": {"title": "转生申请已批准，待办转世", "body": "灵魂「{{soul}}」的转生申请已批准，等待办理转世。"},
        "soul_reborn_here": {"title": "有灵魂投生到本殿", "body": "灵魂「{{soul}}」由 {{tenant}} 办理转世，已投生到本殿。"},
        "rebirth_path_proposed": {"title": "殿里请你改一道转生", "body": "你想去的那一道眼下没有名额，殿里请你改去别的道。请在「申请」里答复。"},
        "rebirth_path_accepted": {"title": "灵魂同意改道", "body": "灵魂「{{soul}}」同意改道，已按原来的批准时间排队。"},
        "rebirth_path_declined": {"title": "灵魂不同意改道", "body": "灵魂「{{soul}}」不同意改道，继续等原来那一道的名额。"},
        "soul_missing": {"title": "灵魂失踪", "body": "灵魂「{{soul}}」被标记为失踪。找到后请在灵魂详情页召回。"},
        "judgment_overdue": {"title": "审判超过期限", "body": "你认领的灵魂「{{soul}}」的审判已超过期限，请尽快办理。"},
        "hall_daily_digest": {
            "title": "今日待办汇总", "body": "{{tenant}}：{{lines}}。",
            "lines": {
                "warrants_due": "阳寿已到、还没发勾魂牒 {{n}} 位",
                "captured": "已拘到、还没交接 {{n}} 位",
                "overdue": "审判超过期限 {{n}} 件",
                "stale": "审判长期没有进展 {{n}} 件",
                "wangsi_ripe": "枉死城期满、可以认领 {{n}} 件",
                "missing": "失踪超过 30 天 {{n}} 位",
                "api_keys": "7 天内到期的接入密钥 {{n}} 个",
                "initial_passwords": "一天内过期的灵魂初始密码 {{n}} 份",
            },
        },
        "rebirth_seat_given": {"title": "轮到你转生了", "body": "本月的转生名额已按等候先后留给你，等殿里办理。名额不会收回。"},
        "rebirth_seat_overdue": {"title": "转生名额待办已超过 7 天", "body": "灵魂「{{soul}}」已有转生名额，满 7 天还没办理转生，请尽快办理。"},
        "rebirth_status_exception": {"title": "转生申请状态更新", "body": "你的转生申请状态：暂停审理。"},
        "rebirth_status_reconsidering": {"title": "转生申请状态更新", "body": "你的转生申请状态：复议中。"},
        "rebirth_status_terminated": {"title": "转生申请状态更新", "body": "你的转生申请状态：已终止。"},
        "cooldown_decided_approved": {"title": "缩短冷却申请有了结果", "body": "你的缩短冷却申请：已批准。"},
        "cooldown_decided_rejected": {"title": "缩短冷却申请有了结果", "body": "你的缩短冷却申请：已驳回。"},
        "assistant_cap_warning": {"title": "助手本月花费已到上限的 80%", "body": "本月估算花费 {{spent}},上限 {{cap}}。到上限时助手会自动关闭;每月 1 日 0 点(UTC)换月。"},
        "assistant_cap_closed": {"title": "助手已自动关闭:本月花费到达上限", "body": "本月估算花费 {{spent}} 已到上限 {{cap}},助手总开关已自动关闭。次月 1 日 0 点(UTC)会自动重开;也可以到「助手管理」页调高上限后手动打开。"},
        "assistant_reopened": {"title": "助手已自动重开:新的一个月", "body": "上个月助手因花费到达上限被自动关闭,本月已自动重开(每月 1 日 0 点 UTC 换月)。"},
        "city_god_case_received": {"title": "城隍收案待初审", "body": "灵魂「{{soul}}」的案子已交到{{city_god}}，等待初审。"},
        "judgment_batch_reassigned_away": {"title": "一批案件已改派", "body": "{{by}} 把你手上 {{soul}} 等 {{count}} 件案件改派给了 {{to}}。理由：{{reason}}"},
        "judgment_reassigned_to_you": {"title": "案件交给了你", "body": "{{by}} 把案件 {{soul}} 交给了你办理。理由：{{reason}}"},
        "judgment_batch_assigned_to_you": {"title": "一批案件交给了你", "body": "{{by}} 把 {{soul}} 等 {{count}} 件案件交给了你办理。"},
        "city_god_case_corrected": {"title": "退回的案子已补正", "body": "{{by}} 补正了灵魂「{{soul}}」的资料，案子已送回{{city_god}}，等待初审。"},
        "judgment_approval_passed": {"title": "审批已通过", "body": "你落印的案件 {{case}}（{{soul}}）审批已全部通过。"},
        "judgment_approval_rejected": {"title": "审批被驳回", "body": "你落印的案件 {{case}}（{{soul}}）审批最终被驳回。"},
        "judgment_approval_rejected_reopened": {"title": "审批被驳回，已重开新案", "body": "你落印的案件 {{case}}（{{soul}}）审批最终被驳回，已重开新案 {{retrial}}，打开查看。"},
        "late_record_filed": {"title": "落印后补记了功过", "body": "{{by}} 在案件 {{case}} 落印后补记了灵魂「{{soul}}」的功过，判决不变。理由：{{reason}}"},
        "late_record_returned": {"title": "读数已变，案子退回重审", "body": "{{by}} 在案件 {{case}} 落印后补记了灵魂「{{soul}}」的功过，读数已变，审批已停，新案 {{retrial}} 等你重审。理由：{{reason}}"},
        "dedication_pending": {"title": "超度回向待确认", "body": "{{by}} 为灵魂「{{soul}}」录了一条超度回向，要另一名官员确认才计分。", "title_by_civ": {"eu": "代祷待确认"}, "body_by_civ": {"eu": "{{by}} 为灵魂「{{soul}}」录了一条代祷，要另一名官员确认才计分。"}},
        "dedication_refused": {"title": "超度回向未获确认", "body": "{{by}} 没有确认你为灵魂「{{soul}}」录的超度回向，不计分。理由：{{reason}}", "title_by_civ": {"eu": "代祷未获确认"}, "body_by_civ": {"eu": "{{by}} 没有确认你为灵魂「{{soul}}」录的代祷，不计分。理由：{{reason}}"}},
        "appeal_awaiting_decision": {"title": "申诉待你作结论", "body": "灵魂「{{soul}}」对案件 {{case}} 的申诉已走完审批，判定成立，等你作出结论。"},
        "appeal_awaiting_claim": {"title": "申诉待认领作结论", "body": "灵魂「{{soul}}」对案件 {{case}} 的申诉已走完审批，判定成立，但终审官员不能作结论。请认领后作出结论。"},
        "appeal_filed": {"title": "有新申诉待认领", "body": "灵魂「{{soul}}」对案件 {{case}} 提出了申诉，等待认领复核。"},
        "appeal_withdrawn": {"title": "你认领的申诉已撤回", "body": "灵魂「{{soul}}」撤回了对案件 {{case}} 的申诉，不必再作结论。"},
        "workflow_cosigners_signed": {"title": "加签人已签完，等你裁决", "body": "{{by}} 已签灵魂「{{soul}}」的审批流「{{workflow}}」的「{{node}}」，加签人都签完了，等你裁决。"},
        "workflow_finished_passed": {"title": "你发起的审批已通过", "body": "你为灵魂「{{soul}}」发起的审批流「{{workflow}}」已全部通过。"},
        "workflow_finished_rejected": {"title": "你发起的审批被驳回", "body": "你为灵魂「{{soul}}」发起的审批流「{{workflow}}」最终被驳回。"},
        # 发了勾魂牒,告诉去拘的守卫(apps/dispatch/capture.py::issue)。
        "capture_warrant_issued": {"title": "有勾魂牒要拘", "body": "{{city_god}}给灵魂「{{soul}}」发了勾魂牒，等待拘到。"},
        "workflow_purgatory_served": {"title": "炼狱复核已结束", "body": "灵魂「{{soul}}」炼狱刑期已满，已升入天堂。审批流「{{workflow}}」随之结束，不必再批。"},
        "city_god_case_returned": {"title": "城隍退回补正", "body": "{{city_god}}退回了灵魂「{{soul}}」的案子，需要补正资料。经办：{{by}}。批语：{{reason}}"},
        "push_device_claimed": {"title": "推送设备已被另一个账号登记", "body": "这个推送设备已被另一个账号登记，这部手机不再收到待办推送。如果不是本人换的手机，请联系管理员。"},
        "wangsi_grievance_filed": {"title": "枉死城有新申诉", "body": "灵魂「{{soul}}」提出了冤情申诉，等待审核。"},
        "account_role_changed": {"title": "你的角色变了", "body": "{{by}} 改了你的角色，现在是：{{role}}。你能用的功能随之变化。有疑问请联系本殿管理员。"},
        "account_organization_changed": {"title": "你的机构变了", "body": "{{by}} 把你调到了机构「{{organization}}」。你看得到的案件和人随之变化。"},
        "account_hall_moved": {"title": "你被调到了另一个殿", "body": "{{by}} 把你的账号调到了「{{tenant}}」。请重新登录，之后看到的是那一殿的案件。"},
        "account_mfa_reset": {"title": "你的两步验证被重置了", "body": "{{by}} 重置了你的两步验证，所有设备已退出。请重新登录并再次开启。如果你没有请人重置，请马上联系管理员。"},
        "account_mfa_required": {"title": "现在要求你开启两步验证", "body": "{{by}} 设置了你的角色必须使用两步验证，已经生效。开启之前不能使用其他功能，请现在就到个人中心开启。"},
        "account_reactivated": {"title": "你的账号重新启用了", "body": "{{by}} 重新启用了你的账号，你可以照常登录。"},
        "officer_invite_expired": {"title": "邀请已过期", "body": "你邀请的 {{email}} 没有在期限内设置密码，邀请链接已经失效。需要的话，到用户管理里重新发送。"},
    },
    "en": {
        "sentence_plan_cancelled": {"title": "Placement plan cancelled", "body": "The placement plan of soul {{soul}} was cancelled. The remaining stops are waived and the plan counts as complete.", "title_by_civ": {"cn": "Sentence plan cancelled"}, "body_by_civ": {"cn": "The sentence plan of soul {{soul}} was cancelled. The rest of the sentence is waived and the plan counts as complete."}},
        "sentence_plan_amended": {"title": "Placement plan changed", "body": "The placement plan of soul {{soul}} has changed, involving {{tenant}}.", "title_by_civ": {"cn": "Sentence plan changed"}, "body_by_civ": {"cn": "The sentence plan of soul {{soul}} has changed, involving {{tenant}}."}},
        "sentence_request_pending": {"title": "Placement plan request pending", "body": "{{tenant}} has filed a request on the placement plan of soul {{soul}}. It awaits the original judge.", "title_by_civ": {"cn": "Sentence plan request pending"}, "body_by_civ": {"cn": "{{tenant}} has filed a request on the sentence plan of soul {{soul}}. It awaits the original judge."}},
        "sentence_request_not_filed": {"title": "Amendment’s plan change not filed", "body": "{{tenant}} concluded an amendment judgment of soul {{soul}} asking to change its placement plan, but the plan then had a request pending or took no more changes. The change was not filed; ask again if it is still needed.", "title_by_civ": {"cn": "Amendment’s plan change not filed"}, "body_by_civ": {"cn": "{{tenant}} concluded an amendment judgment of soul {{soul}} asking to change its sentence plan, but the plan then had a request pending or took no more changes. The change was not filed; ask again if it is still needed."}},
        "sentence_request_decided": {"title": "Placement plan request decided", "body": "The original judge has decided this hall’s request on the placement plan of soul {{soul}}. Open it to see.", "title_by_civ": {"cn": "Sentence plan request decided"}, "body_by_civ": {"cn": "The original judge has decided this hall’s request on the sentence plan of soul {{soul}}. Open it to see."}},
        "sentence_node_active": {"title": "Placement stop begun", "body": "Soul {{soul}} has arrived. Stop {{order}} of its placement plan begins in {{tenant}}.", "title_by_civ": {"cn": "Sentence stop begun"}, "body_by_civ": {"cn": "Soul {{soul}} has arrived. Stop {{order}} of its sentence plan begins in {{tenant}}."}},
        "sentence_node_done": {"title": "Placement stop ended", "body": "Stop {{order}} ({{tenant}}) of the placement plan of soul {{soul}} has ended.", "title_by_civ": {"cn": "Sentence stop ended"}, "body_by_civ": {"cn": "Stop {{order}} ({{tenant}}) of the sentence plan of soul {{soul}} has ended."}},
        "sentence_node_settled": {"title": "Final place reached", "body": "Stop {{order}} ({{tenant}}) of the placement plan of soul {{soul}} is its final place. It goes nowhere after this."},
        "sentence_node_waiting": {"title": "Held after serving", "body": "Soul {{soul}} has served stop {{order}} in {{tenant}} and stays there while a judgment is open. It returns once the judgment is concluded or withdrawn."},
        "sentence_node_refused": {"title": "Placement stop refused", "body": "{{tenant}} refused the transfer for stop {{order}} of the placement plan of soul {{soul}}. The stop is pending again.", "title_by_civ": {"cn": "Sentence stop refused"}, "body_by_civ": {"cn": "{{tenant}} refused the transfer for stop {{order}} of the sentence plan of soul {{soul}}. The stop is pending again."}},
        "sentence_node_not_dispatched": {"title": "Placement stop not dispatched", "body": "The transfer for stop {{order}} ({{tenant}}) of the placement plan of soul {{soul}} could not be started. The stop is still pending; sort out the cause and start it again.", "title_by_civ": {"cn": "Sentence stop not dispatched"}, "body_by_civ": {"cn": "The transfer for stop {{order}} ({{tenant}}) of the sentence plan of soul {{soul}} could not be started. The stop is still pending; sort out the cause and start it again."}},
        "sentence_plan_completed": {"title": "Placement plan completed", "body": "Soul {{soul}} has completed every stop of its placement plan.", "title_by_civ": {"cn": "Sentence plan completed"}, "body_by_civ": {"cn": "Soul {{soul}} has served every stop of its sentence plan."}},
        "sentence_plan_settled": {"title": "Final place settled", "body": "The placement plan of soul {{soul}} is finished. The soul is not reborn."},
        "cross_sentence_submitted": {"title": "Cross-realm judgment stop filled in", "body": "{{tenant}} has submitted stop {{order}} of the placement plan of soul {{soul}}.", "body_by_civ": {"cn": "{{tenant}} has submitted stop {{order}} of the sentence plan of soul {{soul}}."}},
        "password_help_requested": {"title": "Password reset help", "body": "Someone on the sign-in page asked for a password reset for account {{username}}. Once you have confirmed who is asking, reset it under User Management."},
        "password_help_requested_moderator": {"title": "Password reset help", "body": "Someone on the sign-in page asked for a password reset for account {{username}}. Once you have confirmed who is asking, ask an administrator to reset it."},
        "impersonation_started": {"title": "Someone is viewing as you", "body": "{{by}} is viewing the console as you (read only, up to {{minutes}} minutes). Reason: {{reason}}. The whole session is recorded in the audit log."},
        "soul_inbox_assigned": {"title": "A letter handed to you", "body": "{{by}} handed you the letter soul {{soul}} wrote to the hall."},
        "judgment_reassign_requested": {"title": "Reassignment requested", "body": "{{by}} asks for the case of {{soul}} to be reassigned"},
        "judgment_reassign_requested_with_reason": {"title": "Reassignment requested", "body": "{{by}} asks for the case of {{soul}} to be reassigned. Reason: {{reason}}"},
        "dispatch_proposed": {"title": "Dispatch proposal received", "body": "{{source}} proposes to send soul {{soul}} to your hall. It awaits your approval."},
        "dispatch_approved": {"title": "Dispatch proposal approved", "body": "{{target}} approved your hall’s proposal to send soul {{soul}}."},
        "dispatch_rejected": {"title": "Dispatch proposal rejected", "body": "{{target}} rejected your hall’s proposal to send soul {{soul}}. Reason: {{reason}}"},
        "dispatch_rejected_bare": {"title": "Dispatch proposal rejected", "body": "{{target}} rejected your hall’s proposal to send soul {{soul}}."},
        "dispatch_approval_withdrawn": {"title": "Dispatch approval withdrawn", "body": "{{target}} withdrew its approval to receive soul {{soul}}. The dispatch is void and the soul stays in your hall. Reason: {{reason}}"},
        "dispatch_cancelled": {"title": "Dispatch proposal cancelled by its sender", "body": "{{source}} cancelled its proposal to send soul {{soul}}. Reason: {{reason}}"},
        "dispatch_executed": {"title": "Soul handed over", "body": "The dispatch of soul {{soul}} has been carried out; it now resides in {{tenant}}."},
        "dispatch_arrived_for_judgment": {"title": "A soul has arrived for judgment", "body": "Soul {{soul}} has been handed over to your hall and has not been judged. Open a case from the soul’s page."},
        "dispatch_returned": {"title": "Soul returned home", "body": "Soul {{soul}} has ended its residence in {{tenant}} and is back in its home hall."},
        "dispatch_return_blocked": {
            "title": "Residence return blocked",
            "body": (
                "Soul {{soul}} cannot return home while judgments stay open ({{count}}). "
                "It returns once they are concluded or withdrawn."
            ),
        },
        "judgment_flow_ended_for_you": {"title": "Approval flow ended", "body": "{{by}} ended the approval flow of {{soul}}, a case you sealed; its disposition is on hold. Reason: {{reason}}"},
        "judgment_case_reopened_for_you": {"title": "Case reopened", "body": "{{by}} reopened the case of {{soul}} that you sealed; the earlier verdict is void and a new case is open."},
        "judgment_rehearing_requested": {"title": "Another hearing requested", "body": "{{by}} asks for your consent to hear the case of {{soul}} again. Reason: {{reason}}"},
        "judgment_rehearing_approved": {"title": "Another hearing approved", "body": "{{by}} agreed to another hearing of the case of {{soul}}. You may seal it now."},
        "judgment_rehearing_refused": {"title": "Another hearing refused", "body": "{{by}} did not agree to another hearing of the case of {{soul}}. Reason: {{reason}}"},
        "judgment_sealed_for_you": {"title": "Case sealed by someone else", "body": "{{by}} sealed the case of {{soul}} that you had claimed."},
        "judgment_reassigned_away": {"title": "Case reassigned", "body": "{{by}} reassigned your case of {{soul}} to {{to}}. Reason: {{reason}}"},
        "judgment_released_for_you": {"title": "Case released", "body": "{{by}} released your case of {{soul}}; it is unclaimed again. Reason: {{reason}}"},
        "judgment_deferred_for_you": {"title": "Case deferred", "body": "{{by}} deferred your case of {{soul}}. Reason: {{reason}}"},
        "judgment_undeferred_for_you": {"title": "Case no longer deferred", "body": "{{by}} lifted the deferral on your case of {{soul}}. Reason: {{reason}}"},
        "judgment_reopened_on_return": {"title": "Case reopened", "body": "Soul {{soul}} came home before being judged, so its case has been reopened and is waiting to be claimed."},
        "judgment_voided_by_recall": {"title": "Case voided: the soul was recalled", "body": "The judgment of soul {{soul}} was past its deadline, so {{tenant}} has recalled the soul and your case is void. Reason: {{reason}}"},
        "officer_handover_received": {"title": "Work handed over to you", "body": "{{by}} handed {{from}}’s work to you: {{judgments}} judgments, {{appeals}} appeals, {{city_gods}} City Gods, {{letters}} letters."},
        "death_sync_retry_failed": {"title": "Death registration retry failed", "body": "Retry {{count}} of death registration {{reference}} failed again ({{reason}}). See the Death Sync page."},
        "workflow_assigned": {"title": "Approval waiting on you", "body": "The approval flow {{workflow}} of soul {{soul}} is waiting on you."},
        "workflow_node_passed": {"title": "Approval flow update", "body": "The approval flow {{workflow}} of soul {{soul}} has passed {{node}}."},
        "workflow_timeout_reminder": {"title": "Approval overdue", "body": "Step {{node}} of the approval flow {{workflow}} of soul {{soul}} has waited over {{hours}} hours. Please handle it soon."},
        "workflow_timeout_escalated": {"title": "Approval overdue", "body": "Step {{node}} of the approval flow {{workflow}} of soul {{soul}} has waited over {{hours}} hours and has been passed to you."},
        "workflow_timeout_failed": {"title": "Approval timeout failed", "body": "Step {{node}} of the approval flow {{workflow}} of soul {{soul}} timed out, but its timeout action could not be carried out. The flow waits at that step; please handle it by hand."},
        "workflow_pick_nodes": {"title": "Pick this realm’s stations", "body": "{{soul}} · approval flow from {{realm}}; this realm is no. {{order}}. Pick before your turn."},
        "workflow_pick_waiting": {"title": "A flow is waiting for this realm to pick", "body": "{{soul}} · {{realm}}’s stations are done; it continues once this realm picks."},
        "workflow_pick_overdue": {"title": "{{realm}} hasn’t picked in 3 days", "body": "{{soul}} · the flow has waited at {{realm}} for {{n}} days. Remind again, or go with the default flow."},
        "workflow_nodes_adjusted": {"title": "Stations changed in an approval flow", "body": "{{soul}} · {{by}}: restored {{added}}, skipped {{skipped}}. Reason: {{reason}}"},
        "workflow_pick_withdrawn": {"title": "Pick-stations task withdrawn", "body": "The cross-realm judgment “{{title}}” was cancelled; no need to pick stations for {{soul}}."},
        "cross_judgment_joined": {"title": "A hall joined a cross-realm judgment", "body": "{{tenant}} has joined the cross-realm judgment {{title}}."},
        "cross_judgment_seated": {"title": "Invited to a cross-realm judgment", "body": "{{tenant}} has invited your hall to the cross-realm judgment {{title}}."},
        "cross_judgment_convened": {"title": "Cross-realm judgment convened", "body": "The cross-realm judgment {{title}}, which your hall sits on, has been convened."},
        "cross_judgment_concluded": {"title": "Cross-realm judgment concluded", "body": "The cross-realm judgment {{title}} has ended; the bench passed it. Where the soul goes is decided by the original judgment."},
        "cross_judgment_concluded_fail": {"title": "Cross-realm judgment concluded", "body": "The cross-realm judgment {{title}} has ended; the bench did not pass it."},
        "cross_judgment_cancelled": {"title": "Cross-realm judgment cancelled", "body": "The cross-realm judgment {{title}} was cancelled. Reason: {{reason}}"},
        "scheduled_task_failed": {"title": "Scheduled task failed", "body": "{{hall}}: scheduled task {{task}} failed ({{error}}), {{count}} in a row. The run record has the details."},
        "scheduled_task_overdue": {"title": "Scheduled task did not run", "body": "{{hall}}: scheduled task {{task}} was due at {{expected_at}}; no run has been recorded since."},
        "scheduled_task_disabled": {"title": "Scheduled task still switched off", "body": "{{hall}}: scheduled task {{task}} has been switched off for {{days}} days. If that is not intended, switch it back on from the Scheduled tasks page."},
        "scheduled_task_never_runs": {"title": "Scheduled task will never run as scheduled", "body": "{{hall}}: scheduled task {{task}} is switched on, but its current schedule does not run within a year. Change the schedule on the Scheduled tasks page."},
        "webhook_gave_up": {"title": "Webhook deliveries given up", "body": "{{hall}}: deliveries to the webhook at {{host}} still failed after every retry; {{count}} did not arrive. Once the other side is back, redeliver them all from the Webhooks page."},
        "mail_not_sent": {"title": "Mail cannot be sent", "body": "System mail is failing: {{error}}. Reminder mail is retried; codes and password-reset mail are not. Check the mail service."},
        "redis_memory_high": {"title": "Redis is running out of memory", "body": "Redis is using {{percent}}% of its memory. When it is full, sign-in, queues and sending all stop. Free some or raise the limit; see System status on the Scheduled tasks page."},
        "queue_backlog": {"title": "Background jobs are piling up", "body": "{{count}} jobs are waiting in the queue {{queue}}. Check that the worker for it is still running; see System status on the Scheduled tasks page."},
        "error_rate_high": {"title": "Many requests are failing", "body": "{{count}} requests failed in the last one to two hours, {{percent}}% of all. Check the backend log; see System status on the Scheduled tasks page."},
        "outbound_failing": {"title": "An outside service is failing", "body": "{{count}} calls to {{service}} failed in the last one to two hours, {{percent}}% of all. Check that it is running and that its address and key are right; see System status on the Scheduled tasks page."},
        "jobs_given_up": {"title": "Background work was given up", "body": "{{count}} pieces of background work (push, mail or notices) failed every attempt and are no longer tried. Search the backend log for: given up."},
        "soul_account_provisioning_failed": {"title": "Soul account could not be opened", "body": "Soul {{soul}} is registered as dead, but its soul account was not opened. Run {{command}} to open it."},
        "rebirth_status_under_review": {"title": "Rebirth application update", "body": "Your rebirth application is under review."},
        "rebirth_status_rejected": {"title": "Rebirth application update", "body": "Your rebirth application was rejected."},
        "rebirth_status_appealing": {"title": "Rebirth application update", "body": "Your rebirth application is under appeal."},
        "rebirth_status_appeal_rejected": {"title": "Rebirth application update", "body": "The appeal on your rebirth application was rejected."},
        "rebirth_status_approved": {"title": "Rebirth application update", "body": "Your rebirth application was approved."},
        "rebirth_ready": {"title": "Rebirth approved, waiting to be done", "body": "The rebirth application of {{soul}} was approved. The rebirth is waiting to be done."},
        "soul_reborn_here": {"title": "A soul was reborn into this hall", "body": "{{soul}} was reborn into this hall from {{tenant}}."},
        "rebirth_path_proposed": {"title": "Your hall asks you to take another path", "body": "The path you asked for has no place now, and your hall asks you to take another. Answer under Applications."},
        "rebirth_path_accepted": {"title": "The soul agreed to change path", "body": "{{soul}} agreed to the other path and is in its line by the original approval time."},
        "rebirth_path_declined": {"title": "The soul declined to change path", "body": "{{soul}} declined the other path and keeps waiting for a place on the first one."},
        "soul_missing": {"title": "Soul marked lost", "body": "{{soul}} was marked lost. Once found, recall the soul from its page."},
        "judgment_overdue": {"title": "Judgment past its deadline", "body": "The judgment of {{soul}} that you claimed is past its deadline. Please handle it soon."},
        "hall_daily_digest": {
            "title": "Today’s summary of what is due", "body": "{{tenant}}: {{lines}}.",
            "lines": {
                "warrants_due": "Lifespan over, no capture warrant yet: {{n}}",
                "captured": "Captured, not handed over yet: {{n}}",
                "overdue": "Judgments past their deadline: {{n}}",
                "stale": "Judgments with no progress for a long time: {{n}}",
                "wangsi_ripe": "Untimely-death cases whose wait is over, ready to claim: {{n}}",
                "missing": "Souls missing for over 30 days: {{n}}",
                "api_keys": "Access keys expiring within 7 days: {{n}}",
                "initial_passwords": "Souls’ initial passwords expiring within a day: {{n}}",
            },
        },
        "rebirth_seat_given": {"title": "Your turn for rebirth", "body": "A rebirth place this month is held for you by waiting order. The hall will do the rebirth; the place will not be taken back."},
        "rebirth_seat_overdue": {"title": "Rebirth place waiting over 7 days", "body": "{{soul}} has held a rebirth place for 7 days and has not been reborn. Please do the rebirth soon."},
        "rebirth_status_exception": {"title": "Rebirth application update", "body": "The review of your rebirth application is paused."},
        "rebirth_status_reconsidering": {"title": "Rebirth application update", "body": "Your rebirth application is being looked at again."},
        "rebirth_status_terminated": {"title": "Rebirth application update", "body": "Your rebirth application was ended by the hall."},
        "cooldown_decided_approved": {"title": "Cooldown shortening decided", "body": "Your request to shorten the cooldown was approved."},
        "cooldown_decided_rejected": {"title": "Cooldown shortening decided", "body": "Your request to shorten the cooldown was rejected."},
        "assistant_cap_warning": {"title": "Assistant spend at 80% of this month’s cap", "body": "Estimated spend this month is {{spent}} against a cap of {{cap}}. The assistant switches off at the cap; the month rolls over on the 1st at 00:00 UTC."},
        "assistant_cap_closed": {"title": "Assistant switched off: monthly cap reached", "body": "Estimated spend this month, {{spent}}, has reached the cap of {{cap}}, and the assistant master switch is off. It switches back on by itself on the 1st at 00:00 UTC, or raise the cap on the Assistant admin page and switch it on by hand."},
        "assistant_reopened": {"title": "Assistant switched back on: new month", "body": "The assistant was switched off last month when spend reached the cap. It is back on for the new month (the month rolls over on the 1st at 00:00 UTC)."},
        "city_god_case_received": {"title": "New case for first review", "body": "The case of {{soul}} has reached {{city_god}} and is waiting for first review."},
        "judgment_batch_reassigned_away": {"title": "Cases reassigned", "body": "{{by}} reassigned {{count}} of your cases to {{to}}, {{soul}} among them. Reason: {{reason}}"},
        "judgment_reassigned_to_you": {"title": "Case assigned to you", "body": "{{by}} assigned the case of {{soul}} to you. Reason: {{reason}}"},
        "judgment_batch_assigned_to_you": {"title": "Cases assigned to you", "body": "{{by}} assigned {{count}} cases to you, {{soul}} among them."},
        "city_god_case_corrected": {"title": "Returned case corrected", "body": "{{by}} corrected the record of {{soul}}; the case is back with {{city_god}} for first review."},
        "judgment_approval_passed": {"title": "Approval passed", "body": "The case you sealed, {{case}} ({{soul}}), has passed its approval."},
        "judgment_approval_rejected": {"title": "Approval refused", "body": "The case you sealed, {{case}} ({{soul}}), was refused in approval."},
        "judgment_approval_rejected_reopened": {"title": "Approval refused, new case opened", "body": "The case you sealed, {{case}} ({{soul}}), was refused in approval. A new case, {{retrial}}, is open."},
        "late_record_filed": {"title": "Record filed after your seal", "body": "{{by}} filed a merit or demerit record for {{soul}} after case {{case}} was sealed. The verdict stands. Reason: {{reason}}"},
        "late_record_returned": {"title": "The reading changed; the case is back", "body": "{{by}} filed a merit or demerit record for {{soul}} after case {{case}} was sealed. The reading changed, so its approval was stopped and a new case, {{retrial}}, awaits you. Reason: {{reason}}"},
        "dedication_pending": {"title": "Dedication awaiting confirmation", "body": "{{by}} entered a dedication of merit for {{soul}}. It counts only once another officer confirms it.", "title_by_civ": {"eu": "Intercession awaiting confirmation"}, "body_by_civ": {"eu": "{{by}} entered an intercession for {{soul}}. It counts only once another officer confirms it."}},
        "dedication_refused": {"title": "Dedication not confirmed", "body": "{{by}} did not confirm the dedication you entered for {{soul}}; it does not count. Reason: {{reason}}", "title_by_civ": {"eu": "Intercession not confirmed"}, "body_by_civ": {"eu": "{{by}} did not confirm the intercession you entered for {{soul}}; it does not count. Reason: {{reason}}"}},
        "appeal_awaiting_decision": {"title": "Appeal awaiting your decision", "body": "The appeal of {{soul}} on case {{case}} has passed every station and stands. It awaits your decision."},
        "appeal_awaiting_claim": {"title": "Appeal needs someone to conclude it", "body": "The appeal of {{soul}} on case {{case}} has passed every station and stands, but its final judge cannot conclude it. Claim it and decide."},
        "appeal_filed": {"title": "New appeal to claim", "body": "{{soul}} has appealed case {{case}}. It is waiting for an officer to claim it."},
        "appeal_withdrawn": {"title": "An appeal you claimed was withdrawn", "body": "{{soul}} has withdrawn the appeal on case {{case}}. There is nothing left to decide."},
        "workflow_cosigners_signed": {"title": "Co-signers have signed; it waits on you", "body": "{{by}} has signed {{node}} in the approval flow {{workflow}} of soul {{soul}}. Every co-signer has signed; the decision is yours."},
        "workflow_finished_passed": {"title": "The flow you started has passed", "body": "The approval flow {{workflow}} you started for soul {{soul}} has passed every station."},
        "workflow_finished_rejected": {"title": "The flow you started was refused", "body": "The approval flow {{workflow}} you started for soul {{soul}} was refused."},
        "capture_warrant_issued": {"title": "A capture warrant to carry out", "body": "{{city_god}} issued a capture warrant for {{soul}}; the soul is waiting to be captured."},
        "workflow_purgatory_served": {"title": "Purgatory review ended", "body": "{{soul}} has served the term in purgatory and entered heaven. The approval flow {{workflow}} ended with it; there is nothing left to decide."},
        "city_god_case_returned": {"title": "Case returned for correction", "body": "{{city_god}} returned the case of {{soul}}: the record needs correcting. By {{by}}. Note: {{reason}}"},
        "push_device_claimed": {"title": "Your push device was registered by another account", "body": "This push device was registered by another account and no longer gets to-do pushes. If the phone was not changed by its owner, contact an administrator."},
        "wangsi_grievance_filed": {"title": "New grievance in the City of Wrongful Death", "body": "{{soul}} has filed a grievance, waiting for review."},
        "account_role_changed": {"title": "Your role changed", "body": "{{by}} changed your role. It is now: {{role}}. What you can do changes with it. If this looks wrong, contact your hall administrator."},
        "account_organization_changed": {"title": "Your organization changed", "body": "{{by}} moved you to the organization {{organization}}. The cases and people you can see change with it."},
        "account_hall_moved": {"title": "You were moved to another hall", "body": "{{by}} moved your account to {{tenant}}. Sign in again; you now see that hall’s cases."},
        "account_mfa_reset": {"title": "Your two-step verification was reset", "body": "{{by}} reset your two-step verification and signed out every device. Sign in and turn it on again. If you did not ask for this, contact an administrator now."},
        "account_mfa_required": {"title": "Two-step verification is now required for you", "body": "{{by}} made two-step verification mandatory for your role, effective now. Nothing else is available until you turn it on in your profile."},
        "account_reactivated": {"title": "Your account is active again", "body": "{{by}} reactivated your account. You can sign in as before."},
        "officer_invite_expired": {"title": "Invitation expired", "body": "{{email}} did not set a password in time and the invitation link no longer works. Resend it from User Management if it is still needed."},
    },
    "egy": {
        "password_help_requested": {"title": "Dbh · Wehem Sekhem", "body": "Wa Dbh Wehem Sekhem En Aq «{{username}}» Em Aq. Maa Tepy; Er Khet: Wehem Sekhem Em Iri Remetj."},
        "password_help_requested_moderator": {"title": "Dbh · Wehem Sekhem", "body": "Wa Dbh Wehem Sekhem En Aq «{{username}}» Em Aq. Maa Tepy; Er Khet: Dbh Sab Hery Er Wehem Sekhem."},
        "dispatch_return_blocked": {"title": "Ankh Er Taui Khesef", "body": "{{soul}}: Ankh Er Taui Khesef In Wedja {{count}}. Wedja Pehwy, Ankh Er Taui."},
        "sentence_node_active": {"title": "Sekhet Sekher Tepy", "body": "{{soul}}: Iyi-N. Sekhet {{order}} Sekher Em {{tenant}}.", "title_by_civ": {"cn": "Sekhet Sekher Tepy"}, "body_by_civ": {"cn": "{{soul}}: Iyi-N. Sekhet {{order}} Sekher Em {{tenant}}."}},
        "sentence_node_done": {"title": "Sekhet Sekher-N", "body": "{{soul}}: Sekhet {{order}} ({{tenant}}) Sekher-N.", "title_by_civ": {"cn": "Sekhet Sekher-N"}, "body_by_civ": {"cn": "{{soul}}: Sekhet {{order}} ({{tenant}}) Sekher-N."}},
        "sentence_node_waiting": {"title": "Hemes Smen", "body": "{{soul}}: Sekhet {{order}} Em {{tenant}} Sekher-N; Hemes Smen Em Wedja. Wedja Pehwy, Iyi Er Taui Tepy."},
        "sentence_node_refused": {"title": "Sekhet Khesef-N", "body": "{{tenant}}: Hab Sekhet {{order}} En {{soul}} Khesef-N. Sekhet Em Smen.", "title_by_civ": {"cn": "Sekhet Khesef-N"}, "body_by_civ": {"cn": "{{tenant}}: Hab Sekhet {{order}} En {{soul}} Khesef-N. Sekhet Em Smen."}},
        "sentence_node_not_dispatched": {"body": "{{soul}}: Sekhet {{order}} ({{tenant}}) · Hab-Ba Nen Shaa. Sekhet Em Smen Djer; Iri Khet, Er Khet Wehem Shaa.", "title": "Sekhet Sekher: Hab-Ba Nen Tepy", "title_by_civ": {"cn": "Sekhet Sekher: Hab-Ba Nen Tepy"}, "body_by_civ": {"cn": "{{soul}}: Sekhet {{order}} ({{tenant}}) · Hab-Ba Nen Shaa. Sekhet Em Smen Djer; Iri Khet, Er Khet Wehem Shaa."}},
        "sentence_plan_completed": {"title": "Sekher Neb-N", "body": "{{soul}}: Sekhet Neb Sekher-N.", "title_by_civ": {"cn": "Sekher Neb-N"}, "body_by_civ": {"cn": "{{soul}}: Sekhet Neb Sekher-N."}},
        "cross_sentence_submitted": {"title": "Sekhet Sesh-N", "body": "{{tenant}}: Sekhet {{order}} En {{soul}} Sesh-N.", "body_by_civ": {"cn": "{{tenant}}: Sekhet {{order}} En {{soul}} Sesh-N."}},
        "sentence_plan_amended": {"title": "Sekher Semawy-N", "body": "{{soul}}: Sekher Semawy-N Em {{tenant}}.", "title_by_civ": {"cn": "Sekher Semawy-N"}, "body_by_civ": {"cn": "{{soul}}: Sekher Semawy-N Em {{tenant}}."}},
        "sentence_request_pending": {"title": "Dbh Sekher Em Smen", "body": "{{tenant}}: Dbh Sekher En {{soul}}. Sab Wedja Tepy Er Wedja.", "title_by_civ": {"cn": "Dbh Sekher Em Smen"}, "body_by_civ": {"cn": "{{tenant}}: Dbh Sekher En {{soul}}. Sab Wedja Tepy Er Wedja."}},
        "sentence_request_not_filed": {"body": "{{tenant}}: Wedja Semawy Sekhet «{{soul}}» Khetem-N, Dbh Semawy Sekher. Sekher Em Dbh Nen Wedja Djer, Mi Nen Shesep Semawy: Nen Hab-N. Henen: Dbh Wehem.", "body_by_civ": {"cn": "{{tenant}}: Wedja Semawy Sekhet «{{soul}}» Khetem-N, Dbh Semawy Sekher. Sekher Em Dbh Nen Wedja Djer, Mi Nen Shesep Semawy: Nen Hab-N. Henen: Dbh Wehem."}, "title": "Wedja Semawy Sekhet: Semawy Sekher Nen Hab-N", "title_by_civ": {"cn": "Wedja Semawy Sekhet: Semawy Sekher Nen Hab-N"}},
        "sentence_request_decided": {"title": "Dbh Sekher Wedja-N", "body": "{{soul}}: Dbh Wesekhet Pen Wedja-N In Sab Wedja Tepy.", "title_by_civ": {"cn": "Dbh Sekher Wedja-N"}, "body_by_civ": {"cn": "{{soul}}: Dbh Wesekhet Pen Wedja-N In Sab Wedja Tepy."}},
        "sentence_plan_cancelled": {"title": "Sekher Fekh-N", "body": "{{soul}}: Sekher Fekh-N. Ky Sekher Nen; Sekher Neb-N.", "title_by_civ": {"cn": "Sekher Fekh-N"}, "body_by_civ": {"cn": "{{soul}}: Sekher Fekh-N. Ky Sekher Nen; Sekher Neb-N."}},
        "soul_inbox_assigned": {"title": "Sesh Hab Er-Ek", "body": "{{soul}}: Sesh Hab In {{by}} Er-Ek."},
        "judgment_reassign_requested": {"title": "Dbh Hab Ky", "body": "{{by}}: Dbh Hab Ky Wedja En {{soul}}"},
        "dispatch_proposed": {"title": "Dbh Hab-Ba Iyi", "body": "{{source}}: Dbh Hab-Ba Ba «{{soul}}» Er Wesekhet-Ek. Er Hesy-Ek."},
        "dispatch_approved": {"title": "Dbh Hab-Ba Hesy-N", "body": "{{target}}: Hesy Dbh Hab-Ba Ba «{{soul}}» Em Wesekhet-Ek."},
        "dispatch_rejected": {"title": "Dbh Hab-Ba Khesef-N", "body": "{{target}}: Khesef Dbh Hab-Ba Ba «{{soul}}» Em Wesekhet-Ek. Khet Khesef: {{reason}}"},
        "dispatch_rejected_bare": {"title": "Dbh Hab-Ba Khesef-N", "body": "{{target}}: Khesef Dbh Hab-Ba Ba «{{soul}}» Em Wesekhet-Ek."},
        "dispatch_cancelled": {"title": "Dbh Hab-Ba Fekh-N Em Tepy Iri", "body": "{{source}}: Fekh Dbh Hab-Ba Ba «{{soul}}». Khet Fekh: {{reason}}"},
        "impersonation_started": {"title": "Ky Maa Em Ba-Ek", "body": "{{by}} Maa Em Aq Pen (Maa Wa · At {{minutes}} Er Aa). Khet: {{reason}}. Iri Neb: Sesh Em Medu Maa."},
        "judgment_reassign_requested_with_reason": {"title": "Dbh Hab Ky-N", "body": "{{by}}: Dbh Hab Ky · Sep {{soul}}. Khet: {{reason}}"},
        "death_sync_retry_failed": {"title": "Sesh Mut: Nen Iri Wehem", "body": "Sesh Mut {{reference}}: Wehem Iri {{count}} · Nen Iri Wehem ({{reason}}). Maa Demedj Mut."},
        "cross_judgment_concluded": {"title": "Wedja Ta Ky Khetem-N", "body": "Wedja Ta Ky «{{title}}» Khetem-N: Menkh."},
        "cross_judgment_concluded_fail": {"title": "Wedja Ta Ky Khetem-N", "body": "Wedja Ta Ky «{{title}}» Khetem-N: Nen Menkh."},
        "judgment_deferred_for_you": {"title": "Sep Sedjer-N", "body": "{{by}}: Sedjer Sep-Ek {{soul}}. Khet: {{reason}}"},
        "judgment_reassigned_away": {"title": "Sep Hab Ky-N", "body": "{{by}}: Hab Ky Sep-Ek {{soul}} Er {{to}}. Khet: {{reason}}"},
        "judgment_released_for_you": {"title": "Sep Fekh Shesep-N", "body": "{{by}}: Fekh Shesep Sep-Ek {{soul}} · Nen Shesep Djer. Khet: {{reason}}"},
        "judgment_undeferred_for_you": {"title": "Sedjer Fekh-N", "body": "{{by}}: Sedjer Fekh · Sep-Ek {{soul}}. Khet: {{reason}}"},
        "officer_handover_received": {"title": "Sep Redi Er Djes", "body": "{{by}}: Sep {{from}} Redi Er Djes · Wedja {{judgments}} · Sepret {{appeals}} · Chenghuang {{city_gods}} · Shat {{letters}}"},
        "scheduled_task_failed": {"title": "Baku Tera: Nen Iri", "body": "{{hall}} · Baku Tera «{{task}}»: Nen Iri ({{error}}) · {{count}}"},
        "scheduled_task_overdue": {"title": "Baku Tera: Tera Sesh, Nen Iri", "body": "{{hall}} · Baku Tera «{{task}}»: Tera {{expected_at}} Er Iri; Nen Sesh Iri Er Djer"},
        "workflow_assigned": {"title": "Wat Hesy · Iri Min", "body": "{{soul}} · Wat Hesy «{{workflow}}»: Iri Min."},
        "workflow_node_passed": {"title": "Sedjem Wat", "body": "{{soul}} · Wat Hesy «{{workflow}}»: Shem-N «{{node}}»."},
        "workflow_timeout_escalated": {"title": "Wat Hesy: Unut Khetem", "body": "{{soul}} · Wat Hesy «{{workflow}}» · «{{node}}»: Unut {{hours}}, Nen Iri. Hab Er-Ek."},
        "workflow_timeout_reminder": {"title": "Wat Hesy: Unut Khetem", "body": "{{soul}} · Wat Hesy «{{workflow}}» · «{{node}}»: Unut {{hours}}, Nen Iri. Iri Em Khet-N."},
        "workflow_pick_nodes": {"title": "Setep Sekhet Ta Pen", "body": "{{soul}} · Wat Hesy {{realm}}: Ta Pen Hesb {{order}}. Setep Er Tepy Ta Pen."},
        "workflow_pick_waiting": {"title": "Wat Hesy Em Smen · Ta Pen Setep Sekhet", "body": "{{soul}} · {{realm}}: Shem-N. Setep Sekhet Ta Pen, Er Khet Shem."},
        "workflow_pick_overdue": {"title": "{{realm}}: Nen Setep Sekhet · Hru 3", "body": "{{soul}} · Wat Hesy Em Smen · {{realm}} · Hru {{n}}. Wehem Sedjem Sab, Er Shem Mi Wat Hesy Tepy."},
        "workflow_nodes_adjusted": {"title": "Wat Hesy: Sekhet Semawy-N", "body": "{{soul}} · {{by}}: Redi Wehem {{added}} · Iri Tepy {{skipped}}. Khet: {{reason}}"},
        "workflow_pick_withdrawn": {"title": "Setep Sekhet Fekh-N", "body": "Wedja Ta Ky «{{title}}» Fekh-N. {{soul}}: Nen Setep Sekhet."},
        "assistant_cap_closed": {"title": "Hehy Medu Khetem-N: Hesb Abed Er Pehwy", "body": "Hesb Tepy Abed Pen: {{spent}} · Er Pehwy {{cap}}. Wen-Khetem Neb Khetem-N. Abed Mawy: Hru 1, 00:00 UTC — Wen Djes-Ef. Er: Semawy Er Pehwy Em Smen Hehy Medu, Wen Em Djeret."},
        "assistant_cap_warning": {"title": "Hehy Medu: Hesb Abed Pen 80% Er Pehwy", "body": "Hesb Tepy Abed Pen: {{spent}} · Er Pehwy {{cap}}. Er Pehwy: Khetem Djes-Ef. Abed Mawy: Hru 1, 00:00 UTC."},
        "assistant_reopened": {"title": "Hehy Medu Wen Wehem-N: Abed Mawy", "body": "Abed Tepy: Hesb Er Pehwy, Hehy Medu Khetem Djes-Ef. Abed Pen: Wen Wehem-N (Abed Mawy: Hru 1, 00:00 UTC)."},
        "cooldown_decided_approved": {"title": "Dbh Khebi Tera Qebeh · Wedja Mawy", "body": "Dbh Khebi Tera Qebeh-Ek: Hesy-N."},
        "cooldown_decided_rejected": {"title": "Dbh Khebi Tera Qebeh · Wedja Mawy", "body": "Dbh Khebi Tera Qebeh-Ek: Khesef-N."},
        "cross_judgment_cancelled": {"title": "Wedja Ta Ky Fekh-N", "body": "Wedja Ta Ky «{{title}}» Fekh-N. Khet: {{reason}}"},
        "rebirth_status_under_review": {"title": "Dbh Wehem Mesut · Kheperu Mawy", "body": "Dbh Wehem Mesut-Ek: Em Wedja."},
        "rebirth_status_approved": {"title": "Dbh Wehem Mesut · Kheperu Mawy", "body": "Dbh Wehem Mesut-Ek: Hesy-N."},
        "rebirth_status_rejected": {"title": "Dbh Wehem Mesut · Kheperu Mawy", "body": "Dbh Wehem Mesut-Ek: Khesef-N."},
        "rebirth_status_appealing": {"title": "Dbh Wehem Mesut · Kheperu Mawy", "body": "Dbh Wehem Mesut-Ek: Em Sepret."},
        "rebirth_status_appeal_rejected": {"title": "Dbh Wehem Mesut · Kheperu Mawy", "body": "Dbh Wehem Mesut-Ek: Sepret Khesef-N."},
        # 第六十一批 四:状态词照 Design 的 soul_app.status(灵魂端)写。
        "rebirth_status_exception": {"title": "Dbh Wehem Mesut · Kheperu Mawy", "body": "Dbh Wehem Mesut-Ek: Wedja Smen-N."},
        "rebirth_status_reconsidering": {"title": "Dbh Wehem Mesut · Kheperu Mawy", "body": "Dbh Wehem Mesut-Ek: Em Wehem Wedja."},
        "rebirth_status_terminated": {"title": "Dbh Wehem Mesut · Kheperu Mawy", "body": "Dbh Wehem Mesut-Ek: Khetem-N Em Wesekhet."},
        "soul_account_provisioning_failed": {"title": "Aq Ba Nen Iri", "body": "{{soul}}: Sesh Mut-N; Aq Ba Nen Iri. Iri {{command}}: Aq Ba Iri."},
        "city_god_case_received": {"title": "Chenghuang: Sep Mawy · Nen Maa Djer", "body": "{{soul}}: Sep Iyi Er {{city_god}} · Nen Maa Djer."},
        "city_god_case_returned": {"title": "Chenghuang Khesef Er Semawy", "body": "{{city_god}}: Sep {{soul}} Khesef Er Semawy. Sab: {{by}}. Khet: {{reason}}"},
        "wangsi_grievance_filed": {"body": "{{soul}}: Sepret Hab-N · Em Smen Maa.", "title": "Nut Mut Nen Maat · Sepret Mawy"},
        "workflow_timeout_failed": {"title": "Wat Hesy: Unut Khetem · Nen Iri", "body": "{{soul}} · {{workflow}}: Unut Khetem Em «{{node}}», Iri Nen Iri. Wat Smen Dy: Iri Em Djeret."},
        "push_device_claimed": {"title": "Medjat Sedjem: Aq Ky Sesh-N", "body": "Medjat Sedjem Pen: Aq Ky Sesh-N. Medjat Pen: Nen Sedjem Sep Min. Nen Semawy Djes Medjat? Hab Er Sab Hery."},
    },
}

#: 通知类型 → 文案键。不在这里的类型照存下来的 title / message 原样返回。
KIND_BY_TYPE = {
    "DISPATCH_PROPOSED": "dispatch_proposed",
    "DISPATCH_APPROVED": "dispatch_approved",
    "DISPATCH_REJECTED": "dispatch_rejected",
    "DISPATCH_CANCELLED": "dispatch_cancelled",
    "DISPATCH_RETURN_BLOCKED": "dispatch_return_blocked",
    "SENTENCE_NODE_ACTIVE": "sentence_node_active",
    "SENTENCE_NODE_DONE": "sentence_node_done",
    "SENTENCE_NODE_WAITING": "sentence_node_waiting",
    "SENTENCE_NODE_REFUSED": "sentence_node_refused",
    "SENTENCE_PLAN_COMPLETED": "sentence_plan_completed",
    "CROSS_SENTENCE_SUBMITTED": "cross_sentence_submitted",
    "SENTENCE_PLAN_AMENDED": "sentence_plan_amended",
    "SENTENCE_REQUEST_PENDING": "sentence_request_pending",
    "SENTENCE_REQUEST_DECIDED": "sentence_request_decided",
    "SENTENCE_PLAN_CANCELLED": "sentence_plan_cancelled",
    "PASSWORD_HELP_REQUESTED": "password_help_requested",
    "SOUL_INBOX_ASSIGNED": "soul_inbox_assigned",
    "JUDGMENT_REASSIGN_REQUESTED": "judgment_reassign_requested",
    "IMPERSONATION_STARTED": "impersonation_started",
    # 管理员改了账号(`apps/authentication/account_notices.py`),其余几种在 VARIANTS。
    "ACCOUNT_CHANGED": "account_role_changed",
    "DEATH_SYNC_RETRY_FAILED": "death_sync_retry_failed",
    "WORKFLOW_ASSIGNED": "workflow_assigned",
    "JUDGMENT_CONCLUDED": "cross_judgment_concluded",
    "CROSS_JUDGMENT_INVITED": "cross_judgment_joined",
    "JUDGMENT_CLAIM_CHANGED": "judgment_reassigned_away",
    # 城隍初审:收案(给这位城隍名下的官员,没有就给本殿管理员)与退回补正(给本殿管理员),`apps/judgment/city_gods.py`。
    "CITY_GOD_CASE_RECEIVED": "city_god_case_received",
    "CITY_GOD_CASE_RETURNED": "city_god_case_returned",
    # 枉死城的冤情申诉待审(`apps/judgment/wangsi.py::_notify_filed`)。
    "WANGSI_GRIEVANCE_FILED": "wangsi_grievance_filed",
    # 落印人收到的审批结果(`apps/judgment/weighing.py::tell_sealer`)。
    "JUDGMENT_COMPLETED": "judgment_approval_passed",
    # 上诉流程走完,等人作结论(`apps/judgment/appeals.py::on_ladder_finished`)。
    "APPEAL_REQUIRED": "appeal_awaiting_decision",
    # 后台故障(`apps/scheduler/services.py::_notify`、`apps/scheduler/faults.py`)。2027-01-01 前存的是 SYSTEM + kind。
    "SYSTEM_FAULT": "scheduled_task_failed",
}

#: `SYSTEM` 类型没有自己的文案键(它是各种运维消息的兜底类型);发送方把下面之一写进 `params["kind"]`
#: 才按语言渲染,别的 SYSTEM 行照存下来的原文返回。
SYSTEM_KINDS = {
    "scheduled_task_failed", "scheduled_task_overdue", "soul_account_provisioning_failed",
    # 给灵魂的转生申请 / 缩短冷却结果,一种状态一句(`apps/soul_accounts/rebirth.py`)。
    "rebirth_status_under_review", "rebirth_status_rejected", "rebirth_status_appealing",
    "rebirth_status_appeal_rejected", "rebirth_status_approved",
    "rebirth_status_exception", "rebirth_status_reconsidering", "rebirth_status_terminated",
    "cooldown_decided_approved", "cooldown_decided_rejected",
    # 助手花费上限的三种提醒(`apps/soul_assist/usage.py`)。
    "assistant_cap_warning", "assistant_cap_closed", "assistant_reopened",
    # 这位官员的推送设备被另一个账号登记走了(`apps/officer_app/push.py::_register`,审计 A2-04)。
    "push_device_claimed",
    # 给官员:转生申请批准了,等本殿办转世(`apps/soul_accounts/rebirth.py`);有灵魂从别的文明投生到本殿
    # (`apps/reincarnation/services.py`)。
    "rebirth_ready", "soul_reborn_here",
    # 转世名额(`apps/reincarnation/seats.py`):给灵魂,按等候先后得到名额;给官员,占着的名额满 7 天没办。
    "rebirth_seat_given", "rebirth_seat_overdue",
    # 改道(`apps/soul_accounts/rebirth.py::propose_path`):给灵魂,官员提请;给官员,灵魂的答复。
    "rebirth_path_proposed", "rebirth_path_accepted", "rebirth_path_declined",
    # 给邀请人:邀请信过期了还没人接受(`apps/authentication/tasks.py::notify_expired_invites`)。
    "officer_invite_expired",
    # 每日汇总、审判超期、灵魂失踪(`apps/notifications/reminders.py`)。
    "hall_daily_digest", "judgment_overdue", "soul_missing",
}


#: Per-recipient variants of a type’s kind. A sender picks one by writing its
#: name into the row’s `params["kind"]`; `kind_for` honours it only if it is
#: listed here under the type’s own kind, so a row cannot name any other text.
#:
#: `password_help_requested_moderator`: from 2026-09-25 until 2026-11-07 a realm
#: lead (殿主, the MODERATOR role then) was told about a colleague’s 「忘记密码」
#: but could not open user management, so their text said to ask an
#: administrator instead. Nothing sends it any more (every recipient now holds
#: `user.manage`, `apps/authentication/tasks.py::notify_password_help`); it
#: stays so notifications stored before 2026-11-07 still re-render.
VARIANTS = {
    # 系统没能发起调拨(`_dispatch_not_started`):没有哪个殿拒绝过,不能说「被拒」。
    "sentence_node_refused": {"sentence_node_not_dispatched"},
    # 永久的一站不是「结束」,不再转生的灵魂也不是「服完」(apps/sentence_plan/services.py)。
    "sentence_node_done": {"sentence_node_settled"},
    "sentence_plan_completed": {"sentence_plan_settled"},
    "password_help_requested": {"password_help_requested_moderator"},
    # 管理员改了账号的哪一样,一样一句(`apps/authentication/account_notices.py`)。
    "account_role_changed": {"account_organization_changed", "account_hall_moved", "account_mfa_reset",
                             "account_mfa_required", "account_reactivated"},
    # 驳回没写理由时用无理由的句子(没有「理由：」后面空着的一行);批准后又撤回的不说「驳回」。
    "dispatch_rejected": {"dispatch_rejected_bare", "dispatch_approval_withdrawn"},
    # 暂居地结修正审判时要的计划变更,计划那时不收(已有待决请求等):原属殿判官收这一句(apps/dispatch/transfer.py)。
    "sentence_request_pending": {"sentence_request_not_filed"},
    # 请求改派带了理由(手机端必填)就用带「理由」的句子;网页不带理由,旧通知也没有,仍是原句。
    "judgment_reassign_requested": {"judgment_reassign_requested_with_reason",
                                    # 再审第三次起,判官提请殿管理员同意(apps/judgment/rehearing.py)。
                                    "judgment_rehearing_requested"},
    # 同一个 WORKFLOW_ASSIGNED 还用于知会节点经过、超时提醒 / 转交(`params["category"]` 另管通知类别)。
    # 第四十三批:选站待办、门口等待、逾期、加减站、撤回(apps/workflow/segments.py)也走 WORKFLOW_ASSIGNED。
    "workflow_assigned": {"workflow_node_passed", "workflow_timeout_reminder", "workflow_timeout_escalated",
                          "workflow_timeout_failed",
                          # 加签人签完(告诉这一站的审批人)、手动发起的流程走完(告诉发起人)。
                          "workflow_cosigners_signed", "workflow_finished_passed", "workflow_finished_rejected",
                          "workflow_purgatory_served",  # 炼狱期满升了天堂,在走的复核随之结束
                          "workflow_pick_nodes", "workflow_pick_waiting", "workflow_pick_overdue",
                          "workflow_nodes_adjusted", "workflow_pick_withdrawn"},
    # 执行 / 暂居结束告诉另一殿(apps/dispatch/services.py::tell_other_halls):同一次移交的后续,同一个类型。
    "dispatch_approved": {"dispatch_executed", "dispatch_returned", "dispatch_arrived_for_judgment"},
    # 受邀入席、开庭:告诉席上的殿。
    "cross_judgment_joined": {"cross_judgment_seated", "cross_judgment_convened"},
    "cross_judgment_concluded": {"cross_judgment_concluded_fail", "cross_judgment_cancelled"},
    # 替别人做的四件事共用一个类型(JUDGMENT_CLAIM_CHANGED),各自一句(apps/judgment/claims.py::tell_holder)。
    "judgment_reassigned_away": {"judgment_released_for_you", "judgment_deferred_for_you", "judgment_undeferred_for_you",
                                 # 改派 / 派案的接手人:一件一句,一次多件一条汇总。
                                 "judgment_reassigned_to_you", "judgment_batch_assigned_to_you",
                                 "judgment_batch_reassigned_away",
                                 # 官员交接(apps/judgment/handover.py):给接手人的一条汇总。
                                 "officer_handover_received",
                                 # 提前结束暂居后自动重开的案子(apps/dispatch/services.py::_tell_reopened)。
                                 "judgment_reopened_on_return",
                                 # 落印判官:管理员结束了流程、重开了被结束的案(2027-01-01)。
                                 "judgment_flow_ended_for_you", "judgment_case_reopened_for_you",
                                 # 原属殿强制召回,超期的案子作废(同上文件::_tell_recalled)。
                                 "judgment_voided_by_recall",
                                 # 提请再审的答复;别人替认领的判官落了印(2027-01-01)。
                                 "judgment_rehearing_approved", "judgment_rehearing_refused",
                                 "judgment_sealed_for_you"},
    "city_god_case_received": {"city_god_case_corrected", "capture_warrant_issued"},
    "judgment_approval_passed": {"judgment_approval_rejected", "judgment_approval_rejected_reopened",
                                 "late_record_filed", "late_record_returned",
                                 "dedication_pending", "dedication_refused"},
    "appeal_awaiting_decision": {"appeal_awaiting_claim", "appeal_filed", "appeal_withdrawn"},
    "scheduled_task_failed": {"scheduled_task_overdue", "scheduled_task_disabled", "scheduled_task_never_runs",
                              "webhook_gave_up", "mail_not_sent",
                              "redis_memory_high", "queue_backlog", "error_rate_high", "outbound_failing",
                              "jobs_given_up"},
}


def kind_for(notification_type, params):
    """The text a stored notification renders with: its type’s kind, or the
    variant its `params` name when that variant belongs to that kind."""
    kind = KIND_BY_TYPE.get(notification_type)
    variant = (params or {}).get("kind")
    if notification_type == "SYSTEM":
        return variant if variant in SYSTEM_KINDS else None
    return variant if variant in VARIANTS.get(kind, ()) else kind


#: 文明名,语言包 `souls.civilizations` 的副本(同上,`tests/test_official_notify_messages_match_the_language_packs.py`
#: 钉住逐字一致)。第四十三批的选站通知带 `realm_civ`(CHINESE / EGYPTIAN …),渲染时按语言换掉 `{{realm}}`
#: (「中国发起的审批流程」,同客户端的分段头与门口那句)—— 那里原来填的是租户展示名,库里是英文
#: (「Egyptian Afterlife」),中文句子里直接露出来。认不出文明时仍用 `realm`。
CIVILIZATION_NAMES = {
    "zh-Hans": {"CHINESE": "中国", "EUROPEAN": "欧洲", "EGYPTIAN": "埃及", "GREEK": "希腊"},
    "en": {"CHINESE": "Chinese", "EUROPEAN": "European", "EGYPTIAN": "Egyptian", "GREEK": "Greek"},
    "egy": {"CHINESE": "Sherer", "EUROPEAN": "Europa", "EGYPTIAN": "Kemet", "GREEK": "Haunebut"},
}


#: 文明 → 语言包 `_by_civ` 用的短码(与 packages/core 的 `civShortCode` 同一张表)。
PLAN_CIV_SHORT = {"CHINESE": "cn", "EUROPEAN": "eu", "EGYPTIAN": "eg", "GREEK": "gr"}


#: 汇总里各行之间的分隔。
LINE_SEPARATOR = {"zh-Hans": "；", "en": "; "}


def render(locale, kind, params):
    # egy 可以缺 `egyPendingKeys.json` 里的 `official_notify.<kind>`:读作英文,与前端同一条规则(用户 2027-01-01:不再造新词)。
    entry = MESSAGES[locale].get(kind) or MESSAGES["en" if locale == "egy" else DEFAULT_LOCALE][kind]
    # 受刑计划一层的词按计划所属文明换(Design v4 第十二批 1.2):底键是中性的「去处计划」,
    # 地府用 `<字段>_by_civ.cn` 保留「受刑计划」。`plan_civ` 是灵魂原属文明(`SentencePlan` 归它)。
    civ = PLAN_CIV_SHORT.get(params.get("plan_civ") or "")
    title, body = (entry.get(f"{f}_by_civ", {}).get(civ) or entry[f] for f in ("title", "body"))
    if locale != DEFAULT_LOCALE:
        # A name with English of its own travels beside the source (`workflow` / `workflow_en`); blank = the source.
        params = {**params, **{k[:-3]: v for k, v in params.items() if k.endswith("_en") and v}}
    if locale == "egy":
        # Kemet's own word wins over the English (`tenant` / `tenant_egy`, the hall names of sentence_plan.services.hall_params).
        params = {**params, **{k[:-4]: v for k, v in params.items() if k.endswith("_egy") and v}}
    if params.get("realm_civ"):
        names = CIVILIZATION_NAMES.get(locale, CIVILIZATION_NAMES[DEFAULT_LOCALE])
        params = {**params, "realm": names.get(params["realm_civ"], params.get("realm", ""))}
    if "lines" in entry:  # 每日汇总:`counts` 里有几项就写几项
        lines = [entry["lines"][key].replace("{{n}}", str(n))
                 for key, n in (params.get("counts") or {}).items() if key in entry["lines"]]
        params = {**params, "lines": LINE_SEPARATOR.get(locale, LINE_SEPARATOR["en"]).join(lines)}
    # Titles are filled too: `workflow_pick_overdue` (第四十三批) is the first title that names something.
    for name, value in params.items():
        title = title.replace("{{" + name + "}}", str(value))
        body = body.replace("{{" + name + "}}", str(value))
    return title, body


def render_all(notification_type, params):
    """`{locale: {"title", "message"}}` for every locale with copy for this row, or None when the row has no
    kind / params or the params leave a `{{…}}` unfilled (an old row). The WebSocket push uses it: the channel
    group does not know each socket’s language, so the client picks its own."""
    kind = kind_for(notification_type, params)
    if not kind or not params:
        return None
    out = {}
    for locale in MESSAGES:
        title, body = render(locale, kind, params)
        if "{{" in title + body:
            return None
        out[locale] = {"title": title, "message": body}
    return out
