"""F6 write authority, proposals and atomic receipts."""

from dataclasses import dataclass

from pydantic import MISSING, ValidationError

from app.agent.loop import RepeatedHypothesis, WriteCall, WriteReceipt
from app.agent.schemas import (
    ActAppliedResult,
    ActionPayloadInternal,
    ActProposedResult,
    AgentPreview,
    ConfirmProposalResponse,
    ProposalExpectedVersions,
    ProposalPayloadInternal,
    StoredActionNode,
    StoredProposalNode,
    StoredUserNode,
)
from app.agent.tools._common import error
from app.agent.tools.act import (
    ACTION_KINDS,
    ActTool,
    NoChange,
    hypothesis_preview,
    relation_times_preview,
    review_preview,
    verification_preview_value,
    write_preview,
)
from app.agent.tree import TurnStopped, invalid_state
from app.errors import AppError, fixture_read_only, not_found, stale_version
from app.store.agent_writes import (
    AgentMutation,
    action_not_undoable,
    case_clock,
    entity_names,
    undo_hypothesis,
    versions_match,
    visibility_changes,
)
from app.v2_schemas import (
    CreateRelationRequest,
    UpdateVisibilityRequest,
    VersionResponse,
    normalize_relation_tags,
)

_NODE_UNDO_KINDS = {"create_hypothesis", "set_visibility"}


@dataclass
class WritePlan:
    preview: AgentPreview
    versions: ProposalExpectedVersions
    visibility_inverse: dict | None = None


def _versions(rows):
    return {identity: row.get("version", 0) for identity, row in rows.items()}


def _visibility_request(version, args):
    return UpdateVisibilityRequest.model_validate({"version": version} | args)


def _visibility_state(hidden):
    return "隐藏" if hidden else "显示"


def _claims(payload):
    if payload.kind == "create_hypothesis":
        args = payload.args
        return {
            (
                "hypothesis",
                *(
                    args[k]
                    for k in ("from_entity", "to_entity", "relation_type", "predicate")
                ),
            )
        }
    return {
        (category, identity)
        for category, targets in payload.expected_versions.model_dump().items()
        for identity in targets
    }


def _hypothesis_claim(args):
    return args | {"tags": normalize_relation_tags(args["tags"])}


class AgentWrites:
    def __init__(self, cases, graph, sessions, lock_for, publish, now):
        self.cases = cases
        self.graph = graph
        self.sessions = sessions
        self.lock_for = lock_for
        self.publish = publish
        self.now = now

    async def __call__(self, call: WriteCall):
        try:
            command = ActTool.command(call.args)
            scope = call.scope
            if scope.is_sample:
                raise fixture_read_only()
            async with self.lock_for(scope.case_id):
                return await self._write(call, command)
        except NoChange:
            return error("no_change", "此操作不会改变任何字段。")
        except ValidationError:
            return error("invalid_arguments", "操作参数无效。")
        except AppError as exc:
            return error(
                "invalid_arguments" if exc.status_code == 422 else exc.code,
                "无法执行或提出此次修改，请核对参数和对象状态。",
            )

    async def _write(self, call, command):
        scope = call.scope
        group_id, case_id = scope.group_id, scope.case_id
        session_id = call.user.session_id
        async with self.graph.case_transaction(group_id, case_id) as tx:
            user = await self.sessions.agent_owned_node(tx, scope, call.user.id)
            if not isinstance(user, StoredUserNode) or user.session_id != session_id:
                raise not_found("Agent turn is missing")
            if user.payload.mode == "read_only":
                return error("unavailable_tool", "此回合为只读模式。")
            existing = await self.sessions.agent_owned_node(tx, scope, call.node_id)
            if existing is not None:
                if (
                    not isinstance(existing, (StoredActionNode, StoredProposalNode))
                    or existing.turn_id != user.id
                    or existing.session_id != session_id
                ):
                    raise invalid_state(
                        "node_conflict", "Agent write ID already exists"
                    )
                return self._receipt(existing)
            if user.status != "running":
                raise TurnStopped("canceled")
            version = await self.graph.check_version(tx, group_id, case_id)
            plan = await self._plan(tx, scope, command, version)
            fields = {
                "id": call.node_id,
                "session_id": session_id,
                "turn_id": user.id,
                "parent_id": call.parent_id,
                "seq": call.seq,
                "case_version": version,
                "created_at_ts": self.now(),
                "source_ids": [],
            }
            args = call.args["args"]
            if (
                user.payload.mode == "auto_organize"
                and user.payload.origin == "typed"
                and command.kind in ACTION_KINDS
            ):
                if command.kind == "create_hypothesis":
                    claim = args | {"tags": command.args["tags"]}
                    actions = await self.sessions.agent_turn_actions(tx, scope, user)
                    if any(
                        node.payload.kind == "create_hypothesis"
                        and node.payload.args
                        and _hypothesis_claim(node.payload.args) == claim
                        for node in actions
                    ):
                        await self.sessions.agent_check_sources(
                            scope,
                            call.deletion_version,
                            set(call.source_ids),
                            transaction=tx,
                        )
                        # The prior action may have been undone or its relation deleted.
                        return RepeatedHypothesis()
                applied_version, result, inverse, _ = await self._apply(
                    tx, scope, command, plan, version, call.node_id, session_id
                )
                fields["case_version"] = applied_version
                node = StoredActionNode(
                    **fields,
                    status="applied",
                    payload=ActionPayloadInternal(
                        kind=command.kind,
                        args=args,
                        reason=command.reason,
                        result=result,
                        inverse=inverse,
                    ),
                )
            else:
                payload = ProposalPayloadInternal(
                    kind=command.kind,
                    args=args,
                    reason=command.reason,
                    preview=plan.preview,
                    expected_versions=plan.versions,
                )
                for pending in await self.sessions.agent_pending_proposals(
                    tx, scope, user
                ):
                    if _claims(payload) & _claims(pending.payload):
                        raise invalid_state(
                            "conflicting_proposal",
                            "A pending proposal already targets these objects",
                        )
                node = StoredProposalNode(**fields, status="pending", payload=payload)
            await self.sessions.agent_append_node(
                scope,
                node,
                call.deletion_version,
                set(call.source_ids),
                set(call.source_ids),
                transaction=tx,
            )
            receipt = self._receipt(node)
        self._publish(scope, version, node.case_version)
        return receipt

    @staticmethod
    def _receipt(node):
        if isinstance(node, StoredProposalNode):
            return WriteReceipt(node, ActProposedResult(node_id=node.id))
        kind, result = node.payload.kind, node.payload.result
        match kind:
            case "create_hypothesis":
                summary = "已记录 1 条待核实假设。"
            case "set_visibility":
                count = len(result["entities"]) + len(result["relations"])
                summary = f"已修改 {count} 个对象的可见性。"
            case "set_tags":
                summary = "已更新关系标签。"
        return WriteReceipt(
            node, ActAppliedResult(node_id=node.id, summary_zh=summary, result=result)
        )

    async def _plan(self, tx, scope, command, version):
        kind, args = command.kind, command.args
        group_id = scope.group_id
        versions = ProposalExpectedVersions(entities={}, relations={}, reviews={})
        request = {"version": version} | args
        agent = AgentMutation(tx, preview=True)
        keys = {"group_id": group_id, "case_id": scope.case_id, "agent": agent}
        match kind:
            case "create_hypothesis":
                body = CreateRelationRequest.model_validate(request)
                ids = {body.from_entity, body.to_entity}
                entities = await self.graph.load_nodes(tx, group_id, "Entity", ids)
                if entities.keys() != ids:
                    raise not_found("Relation endpoint is missing")
                versions.entities = _versions(entities)
                preview = hypothesis_preview(
                    body,
                    await entity_names(tx, group_id, ids),
                    await case_clock(tx, group_id, scope.case_id),
                )
            case "set_visibility":
                inverse = await visibility_changes(
                    self.graph, tx, group_id, _visibility_request(version, args)
                )
                versions.entities = {
                    i: v["version"] - 1 for i, v in inverse["entities"].items()
                }
                versions.relations = {
                    i: v["version"] - 1 for i, v in inverse["relations"].items()
                }
                if not any(inverse.values()):
                    raise NoChange
                names = await entity_names(tx, group_id, versions.entities)
                relations = await self.graph.load_nodes(
                    tx, group_id, "VT_Relation", set(versions.relations)
                )
                relation_names = {
                    i: r.get("statement_override")
                    or r.get("statement")
                    or r.get("predicate")
                    or i
                    for i, r in relations.items()
                }
                changes = [
                    (
                        (names if category == "entities" else relation_names).get(i, i),
                        _visibility_state(v["prev_hidden"]),
                        _visibility_state(not v["prev_hidden"]),
                    )
                    for category, targets in inverse.items()
                    for i, v in targets.items()
                ]
                return WritePlan(
                    write_preview(
                        "修改可见性", f"修改 {len(changes)} 个对象的可见性。", changes
                    ),
                    versions,
                    inverse,
                )
            case "merge_entities":
                versions.entities = await self.cases.merge_entities(
                    **keys,
                    target_id=args["canonical_id"],
                    member_ids=args["alias_ids"],
                    canonical_name=args["canonical_name"].strip() or None,
                    expected_version=version,
                )
                names = await entity_names(tx, group_id, versions.entities)
                canonical = names[args["canonical_id"]]
                merged_name = args["canonical_name"].strip() or canonical
                changes = [
                    ("合并成员", names[i], merged_name) for i in args["alias_ids"]
                ]
                if merged_name != canonical:
                    changes.append(("主实体名称", canonical, merged_name))
                preview = write_preview(
                    "合并实体",
                    f"将 {len(args['alias_ids'])} 个实体合并到{merged_name}。",
                    changes,
                )
            case "resolve_review":
                review_id = request.pop("review_id")
                reviews = await self.graph.load_nodes(
                    tx, group_id, "VT_ReviewItem", {review_id}
                )
                if not reviews:
                    raise not_found("Review is missing")
                versions.reviews = _versions(reviews)
                data = await self.cases.resolve_review(
                    **keys,
                    review_id=review_id,
                    request=request | {"version": versions.reviews[review_id]},
                    expected_version=version,
                )
                versions.relations = _versions(data["relations"])
                preview = review_preview(
                    args["action"], data, await case_clock(tx, group_id, scope.case_id)
                )
            case _:
                preview = await self._relation_preview(
                    tx, scope, command, keys, versions
                )
        return WritePlan(preview, versions)

    async def _relation_preview(self, tx, scope, command, keys, versions):
        args = command.args.copy()
        relation_id = args.pop("relation_id")
        relations = await self.graph.load_nodes(
            tx, scope.group_id, "VT_Relation", {relation_id}
        )
        if not relations:
            raise not_found("Relation is missing")
        versions.relations = _versions(relations)
        request = {"version": versions.relations[relation_id]} | args
        if command.kind == "edit_relation_times":
            data = await self.cases.patch_relation_times(
                **keys, relation_id=relation_id, request=request
            )
            if not data["changes"]:
                raise NoChange
            versions.reviews = _versions({r["id"]: r for r in data["reviews"]})
            zone = await case_clock(tx, scope.group_id, scope.case_id)
            return relation_times_preview(data, zone)
        data = await self.cases.patch_relation(
            **keys, relation_id=relation_id, request=request
        )
        versions.relations.update(_versions(data["peers"]))
        before, after = data["before"], data["before"] | data["changes"]
        if command.kind == "set_tags":
            old, new = before.get("tags") or [], after.get("tags") or []
            if old == new:
                raise NoChange
            return write_preview(
                "修改关系标签",
                "替换这条关系的标签。",
                [
                    ("标签", "、".join(old) or "无", "、".join(new) or "无"),
                ],
            )

        old, new = verification_preview_value(before), verification_preview_value(after)
        if old == new:
            raise NoChange
        return write_preview(
            "修改核实状态",
            "调整这条关系的核实状态。",
            [("核实状态", old, new)],
        )

    async def _apply(self, tx, scope, command, plan, version, node_id, session_id):
        kind, args = command.kind, command.args
        agent = AgentMutation(
            tx,
            origin={
                "proposed_by": "agent",
                "agent_session_id": session_id,
                "agent_node_id": node_id,
            },
        )
        keys = {"group_id": scope.group_id, "case_id": scope.case_id, "agent": agent}
        request = {"version": version} | args
        match kind:
            case "create_hypothesis":
                row = await self.cases.create_relation(**keys, request=request)
                result = {"relation_id": row["id"]}
                return (
                    row["version"],
                    result,
                    result | {"expected_relation_version": 1},
                    None,
                )
            case "set_visibility":
                inverse = plan.visibility_inverse
                row = await self.cases.update_visibility(
                    **keys, request=_visibility_request(version, args)
                )
                result = {
                    key: {i: not state["prev_hidden"] for i, state in targets.items()}
                    for key, targets in inverse.items()
                }
                return row.version, result, inverse, None
            case "merge_entities":
                row = await self.cases.merge_entities(
                    **keys,
                    target_id=args["canonical_id"],
                    member_ids=args["alias_ids"],
                    canonical_name=args["canonical_name"].strip() or None,
                    expected_version=version,
                )
            case "resolve_review":
                review_id = request.pop("review_id")
                request["version"] = plan.versions.reviews[review_id]
                row = await self.cases.resolve_review(
                    **keys,
                    review_id=review_id,
                    request=request,
                    expected_version=version,
                    expected_target_versions=plan.versions.relations,
                )
            case _:
                relation_id = request.pop("relation_id")
                request["version"] = plan.versions.relations[relation_id]
                service = (
                    self.cases.patch_relation_times
                    if kind == "edit_relation_times"
                    else self.cases.patch_relation
                )
                row = await service(**keys, relation_id=relation_id, request=request)
        if row["decision_id"] is None:
            raise NoChange
        result = {"decision_id": row["decision_id"]}
        return row["version"], result, result, row["decision_id"]

    async def _require_node(self, tx, scope, node_id, kinds):
        node = await self.sessions.agent_owned_node(tx, scope, node_id)
        if not isinstance(node, kinds):
            raise not_found("Agent write is missing")
        return node

    @staticmethod
    def _writable(scope):
        if scope.is_sample:
            raise fixture_read_only()

    async def confirm(self, scope, node_id):
        self._writable(scope)
        group_id, case_id = scope.group_id, scope.case_id
        async with self.lock_for(case_id):
            async with self.graph.case_transaction(group_id, case_id) as tx:
                node = await self._require_node(tx, scope, node_id, StoredProposalNode)
                if node.status in {"applied", "undone"}:
                    decision_id = node.payload.decision_id
                    return ConfirmProposalResponse(
                        decision_id=None if decision_id is MISSING else decision_id,
                        version=node.case_version,
                    )
                version = await self.graph.check_version(tx, group_id, case_id)
                receipt = await self._confirm_pending(tx, scope, node, version)
            if receipt is None:
                raise stale_version(reason="target_revision_changed", version=version)
            self._publish(scope, version, receipt.version)
            return receipt

    async def _confirm_pending(self, tx, scope, node, version):
        if node.status == "stale":
            return None
        if node.status != "pending":
            raise invalid_state("proposal_closed", "Proposal is no longer pending")
        payload = node.payload
        expected = payload.expected_versions.model_dump()
        plan = None
        if await versions_match(self.graph, tx, scope.group_id, expected):
            command = ActTool.command(
                {"kind": payload.kind, "args": payload.args, "reason": payload.reason}
            )
            try:
                plan = await self._plan(tx, scope, command, version)
            except NoChange:
                pass
            except AppError as exc:
                if exc.code not in {"stale_version", "not_found", "invalid_state"}:
                    raise
        if plan is None or plan.versions != payload.expected_versions:
            await self.sessions.agent_transition_write(tx, scope, node, "stale")
            return None
        revision, _, inverse, decision_id = await self._apply(
            tx, scope, command, plan, version, node.id, node.session_id
        )
        if decision_id is None:
            payload.inverse = inverse
        else:
            payload.decision_id = decision_id
        await self.sessions.agent_transition_write(
            tx, scope, node, "applied", version=revision
        )
        return ConfirmProposalResponse(decision_id=decision_id, version=revision)

    async def dismiss(self, scope, node_id):
        self._writable(scope)
        async with (
            self.lock_for(scope.case_id),
            self.graph.case_transaction(scope.group_id, scope.case_id) as tx,
        ):
            node = await self._require_node(tx, scope, node_id, StoredProposalNode)
            if node.status != "pending":
                raise invalid_state("proposal_closed", "Proposal is no longer pending")
            await self.sessions.agent_transition_write(tx, scope, node, "dismissed")

    async def undo(self, scope, node_id):
        self._writable(scope)
        group_id, case_id = scope.group_id, scope.case_id
        async with self.lock_for(case_id):
            async with self.graph.case_transaction(group_id, case_id) as tx:
                node = await self._require_node(
                    tx, scope, node_id, (StoredActionNode, StoredProposalNode)
                )
                kind, inverse = node.payload.kind, node.payload.inverse
                if (
                    node.status != "applied"
                    or inverse in (None, MISSING)
                    or (node.kind == "proposal" and kind not in _NODE_UNDO_KINDS)
                ):
                    raise action_not_undoable()
                version = await self.graph.check_version(tx, group_id, case_id)
                if kind == "set_tags":
                    try:
                        result = await self.cases.undo_decision(
                            group_id=group_id,
                            case_id=case_id,
                            decision_id=inverse["decision_id"],
                            agent=AgentMutation(tx),
                        )
                    except AppError as exc:
                        if exc.code not in {
                            "stale_version",
                            "not_undoable",
                            "not_found",
                        }:
                            raise
                        raise action_not_undoable() from exc
                else:
                    if kind == "create_hypothesis":
                        revision = await undo_hypothesis(
                            self.graph, tx, group_id, case_id, inverse
                        )
                        result = VersionResponse(version=revision)
                    else:
                        result = await self._undo_visibility(
                            tx, scope, inverse, version
                        )
                    await self.sessions.agent_transition_write(
                        tx, scope, node, "undone"
                    )
            self._publish(scope, version, result.version)
            return result

    async def _undo_visibility(self, tx, scope, inverse, version):
        expected = {
            category: {i: target["version"] for i, target in targets.items()}
            for category, targets in inverse.items()
        }
        if not await versions_match(self.graph, tx, scope.group_id, expected):
            raise action_not_undoable()
        changes = {
            category: [
                {"id": i, "hidden": target["prev_hidden"]}
                for i, target in targets.items()
            ]
            for category, targets in inverse.items()
        }
        return await self.cases.update_visibility(
            group_id=scope.group_id,
            case_id=scope.case_id,
            request=_visibility_request(version, changes),
            agent=AgentMutation(tx),
        )

    def _publish(self, scope, before, after):
        if after > before:
            self.publish(scope.case_id, "graph.changed", {"version": after})
