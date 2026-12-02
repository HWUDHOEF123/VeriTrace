# 14 · References

> Index: [README](README.md)

1. **Graphiti** `v0.31.2` (the pinned and reviewed release): [github.com/getzep/graphiti/tree/v0.31.2](https://github.com/getzep/graphiti/tree/v0.31.2) · [PyPI](https://pypi.org/project/graphiti-core/0.31.2/)
2. **DeepSeek API**:
   - [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)
   - [Thinking mode](https://api-docs.deepseek.com/guides/thinking_mode/)
   - [Vision](https://api-docs.deepseek.com/guides/vision/)
3. **React Flow / XYFlow**:
   - [Performance](https://reactflow.dev/learn/advanced-use/performance)
   - [Accessibility](https://reactflow.dev/learn/advanced-use/accessibility)
4. **Neo4j**:
   - [Full-text indexes and analyzers (incl. `cjk`)](https://neo4j.com/docs/cypher-manual/5/indexes/search-indexes/full-text-indexes/)
   - [Cypher Shell](https://neo4j.com/docs/operations-manual/current/cypher-shell/)
5. **Server-sent events**: [HTML standard](https://html.spec.whatwg.org/multipage/server-sent-events.html) · [Fetch standard](https://fetch.spec.whatwg.org/)
6. **Background frameworks**:
   - The POLE data model (Person–Object–Location–Event), as used in policing, underlies the ontology in [03](03-domain-model.md).
   - The NATO Admiralty code and ICD 203 informed the reliability and confidence wording ([04](04-sources-and-tiers.md), [F6](features/F6-investigation-agent.md)). Neither is adopted as product terminology.
7. **Microsoft GraphRAG** (related work; see Exploration): [github.com/microsoft/graphrag](https://github.com/microsoft/graphrag)
8. **Alibaba Bailian / DashScope (OpenAI-compatible embeddings)**: [OpenAI compatibility docs](https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope) (serves `qwen3.7-text-embedding` via `/compatible-mode/v1`)
9. **PDF text extraction**: a permissively licensed PDF library, chosen at implementation, extracts PDF text off the event loop in `app/intake/text.py` ([13](13-setup.md#requirements))
