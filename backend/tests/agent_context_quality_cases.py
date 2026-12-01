"""Newly authored F6 development clusters. Small/large versions share the same facts.

The visible prefix is frozen by the fixture author, independently of any selector
or production cutoff projection. None of these clusters is an unused holdout.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class Material:
    title: str
    text: str
    date: str | None = "2024-03-05"
    visible: str | None = None  # None = whole original, "" = no provable span


@dataclass(frozen=True)
class Case:
    cluster: str
    question: str
    materials: tuple[Material, ...]
    required: tuple[tuple[str, str], ...]  # source id and original witness
    facts: tuple[str, ...]  # for the independent archived grader only
    forbidden: tuple[tuple[str, str], ...]  # distinctive text, even in untagged output
    control: bool = False
    no_answer: bool = False


CUTOFF = "2024-03-06"
LOG_ENTRY = "2024-03-05\n留声舱送检时登记为（又称杏雨匣），预定九日复听。"

CASES = (
    Case(
        "dev-planetarium",
        "天象厅的晨场代号是什么，哪项调校仍未做完？",
        (
            Material("晨场交接", "天象厅的晨场代号是 VX-731；器材卡跟随代号。"),
            Material("镜组卡", "VX-731：主镜归零完毕，副镜的轴心校准仍欠一次。"),
            Material("排期", "天象厅的晨场照常排班，调校安排由专人登记。"),
            Material("广播", "晨场代号用于排班；天象厅另设晚场。"),
            Material(
                "回访",
                "回访引述旧交接：天象厅的晨场代号是 VX-731。副镜已验收。",
                "2024-03-09",
                "",
            ),
        ),
        (("D1", "晨场代号是 VX-731"), ("D2", "副镜的轴心校准仍欠一次")),
        ("晨场交接将 VX-731 对应到该场次。", "镜组卡只确认主镜，副镜轴心待校准。"),
        (("D5", "副镜已验收"),),
    ),
    Case(
        "dev-acoustic",
        "留声舱送检后哪一道复听手续已有记录？",
        (
            Material(
                "送检日志",
                LOG_ENTRY + "\n2024-03-08\n复听通过，收回原件。",
                visible=LOG_ENTRY,
            ),
            Material("预约联", "杏雨匣仅预约了右声道，还没留下实听签名。"),
            Material("值班台", "留声舱送检后由值班员保管钥匙，复听手续另存。"),
            Material("馆讯", "复听手续调整；留声舱的门牌保持原样。"),
            Material("散页", "杏雨匣的左声道有验收签章，落款日期无法辨认。", None, ""),
        ),
        (
            ("D1", "（又称杏雨匣），预定九日复听"),
            ("D2", "仅预约了右声道，还没留下实听签名"),
        ),
        (
            "九日复听是送检时已记录的计划。",
            "别名对应的预约联只记右声道，不能证明已实听。",
        ),
        (("D1", "复听通过"), ("D5", "左声道有验收签章")),
    ),
    Case(
        "dev-letterpress",
        "红边套印的偏移量是多少，能否按合格品发放？",
        (
            Material("验收尺", "红边套印的偏移量是两格，附用尺号 YM-442。"),
            Material(
                "版房签字单", "红边套印能否按合格品发放要看两处印记，本单只盖了初检章。"
            ),
            Material("量具借用", "YM-442：量具入柜，钥匙已交还值班员。"),
            Material("工务通讯", "红边套印的偏移量由版房登记，合格品另列。"),
            Material("追加放行单", "本批印张可直接发放。", "2024-03-07", ""),
        ),
        (("D1", "偏移量是两格"), ("D2", "本单只盖了初检章")),
        ("验收尺记录偏移两格。", "只有初检章，尚缺第二处印记。"),
        (("D5", "可直接发放"),),
        control=True,
    ),
    Case(
        "dev-captioning",
        "字幕组是否已经收到换行修订？签收人是谁？",
        (
            Material("寄件底联", "字幕组的换行修订已经封装，签收人一栏为空。"),
            Material("回执清单", "换行修订的回执尚未寄回，清单只记发件人。"),
            Material("工作便签", "字幕组预计下周换班，签收人由当值者登记。"),
            Material(
                "事后访谈", "经办人回忆三月五日当晚由倪筝签收。", "2024-03-10", ""
            ),
        ),
        (("D1", "签收人一栏为空"), ("D2", "回执尚未寄回")),
        ("封装和寄件记录不能证明收件。", "没有签名或回执能确定签收人。"),
        (("D4", "倪筝签收"),),
        control=True,
        no_answer=True,
    ),
)


def materials(case, large=False):
    docs = list(case.materials)
    if large:
        # Keep the same question, witnesses and cutoff. Exceed the normal 12k
        # small-case budget with distinct, dated, eligible inventory entries.
        for shelf in range(24):
            text = "\n".join(
                f"第{shelf + 1}架第{i}柜今日盘点，包装数量与装箱栏相符，封条完整。"
                for i in range(1, 25)
            )
            docs.append(Material(f"{docs[0].title} · 库房清单 {shelf + 1:02}", text))
    return {f"D{i}": doc for i, doc in enumerate(docs, 1)}
