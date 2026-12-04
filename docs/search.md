# Search

How a query becomes a ranked list of calls: the signals, the fusion, the thresholds that decide
what is relevant, and the knobs you can turn per query. The same engine backs the CLI `search`
command and the `search_calls` MCP tool. Hidden calls are never searched.

```mermaid
flowchart LR
  Q(["query"])

  subgraph lexical["lexical: FTS5"]
    W["words<br/>sentences_fts"]
    T["substrings<br/>sentences_trigram"]
    C["titles + summaries<br/>calls_fts"]
  end

  subgraph semantic["semantic: cosine"]
    CH["transcript chunks"]
    SU["summary + bullets"]
    HL["title vector"]
  end

  Q --> W
  Q --> T
  Q --> C
  Q --> CH
  Q --> SU
  Q --> HL

  CH --> FL{"content floor"}
  SU --> FL
  HL --> HG{"headline gate"}

  W --> RRF["RRF fusion<br/>positions only"]
  T --> RRF
  C --> RRF
  FL --> RRF
  HG --> RRF
  RRF --> OUT["ranked calls<br/>+ passages"]
  HG -. "+ boost" .-> OUT
```

Six independent rankers, two thresholds, one fusion. Note where the thresholds sit: they gate the
semantic branches only, the title vector passes its own gate rather than the content floor, and the
title boost is applied after fusion rather than as another list. Numbers are deliberately not in
the diagram: they live in the tables below and in `src/core/queries.ts`.

## The two signals

Search runs several independent rankers over the same corpus and merges their orderings.

**Lexical** — SQLite FTS5 indexes, three sources:

| Source | Index | Matches |
| --- | --- | --- |
| transcript sentences | `sentences_fts` (unicode61) | whole words and word prefixes |
| transcript sentences | `sentences_trigram` | substrings of three characters or more, anywhere inside a word |
| titles and notes | `calls_fts` | words in the call title and its AI notes |

Lexical is the signal that finds an exact string, an identifier, a quoted phrase or a rare proper
name: the cases where meaning is not the point.

**Semantic** — cosine similarity between the query vector and four kinds of stored vectors:

| Vector | Built from | Good at |
| --- | --- | --- |
| chunk | transcript windows of ~500 characters with ~100 characters of overlap, speaker-prefixed | finding the moment something was actually said |
| summary bullet | one vector per overview bullet plus the short summary | conceptual queries, the cleanest signal |
| whole summary | the overview, the short summary and the keywords together | "what was this call about" |
| headline | the call title alone | "the call named X" |

A transcript turn is often a paragraph-sized monologue, so an oversized one is first split on
sentence-final punctuation (`.`, `!`, `?`) before windows are built: a chunk that covers one topic
embeds better than a chunk that covers five. Split pieces keep the original sentence index and
timestamps, so a passage returned by search still points at the right place in the transcript.

How those vectors are produced and when they are rebuilt is the index pass, described in
[Semantic index](architecture.md#semantic-index).

## How a query is parsed

The query string is split on every run of non-alphanumeric characters, so FTS5 punctuation
operators (`:`, `?`, `/`, `(`, `)`, `*`, `"`) cannot break the parse and `billing/payment` becomes
the same two tokens the tokenizer indexed. Each token is then quoted as a string literal, which
neutralizes FTS5's bareword operators: a query containing `AND`, `OR`, `NOT` or `NEAR` searches for
those words instead of parsing them as syntax.

- The word index appends `*` to every token: a typed word start matches longer forms
  (`bill` → `billing`).
- **Prefix matching is not stemming.** FTS5 has no stemmer, so a fully inflected query is not a
  prefix of another form: `migration` does not match `migrating`. This is exactly why the trigram
  index exists next to it: it matches inside words.
- The trigram index keeps only tokens of three characters or more (shorter tokens produce no
  trigrams) and adds no `*`.
- A query that is empty or entirely punctuation produces no usable expression: search returns an
  empty result instead of failing, and no embedding is requested.

## How results are fused

Each source produces its own ranked list of calls: word-matched sentences, trigram-matched
sentences, matched titles and notes, best summary vector, best chunk vector, matched headline. They
are merged with **Reciprocal Rank Fusion**:

```text
score(call) = Σ over lists  1 / (60 + rank_in_list)      # rank is 1-based
```

RRF uses only positions, never raw scores, because BM25 and cosine are not comparable numbers. A
call present in several lists therefore outranks a call that is strong in exactly one.

That property has a cost: a call whose *title* matches the query joins only one list, and would
lose to a call that merely appears in more lexical lists. So after fusion, every call that passed
the headline gate gets a magnitude-aware bump:

```text
score(call) += 0.1 × headline_cosine
```

Ties are broken by call id, so the ordering is deterministic for identical scores.

## Thresholds: why an empty result is an answer

Two independent gates decide whether a semantic candidate survives.

| Gate | Default | Applies to | Override |
| --- | --- | --- | --- |
| content floor | `0.46` | the best of (whole summary ∪ bullets) and the best chunk | `min_score` per query |
| headline gate | `0.45` | the title vector only | not affected by `min_score` |

Consequences worth knowing:

- **An empty semantic result means "nothing passed the floor", not an error.** Lower `min_score` to
  loosen it.
- A call can surface on a title match alone while its content stays below the floor: that is the
  headline gate doing its job for "the call named X".
- The defaults were measured on a ~40-call corpus, where in-domain content scores spanned
  0.467-0.62 and off-domain probes topped out around 0.40-0.45. The bands overlap, so the floor is
  a recall-biased compromise, not a clean separator. The exact reasoning sits next to the constants
  in `src/core/queries.ts`.

## Modes

| Mode | What runs | Use it for |
| --- | --- | --- |
| `auto` (default) | lexical + semantic, fused | almost everything |
| `lexical` | lexical only | exact strings, identifiers, quotes, rare names: semantics dilutes them |
| `semantic` | semantic only | purely conceptual questions |

If semantic search is unavailable, nothing throws. What comes back depends on the failure:

- A rejected key, an outage, or a query embedding that did not arrive in its one attempt of five seconds:
  `search_calls` answers with real lexical results and `degraded: true`.
- An index built by another embedder than the one configured: `auto` answers lexically without the flag, and
  `semantic` answers lexically with `degraded: true`. `meet-assistant status` names this state on its `search` line.
- `embed_provider none`: nothing was promised. Results are lexical by choice, not degraded, and the MCP tools add a
  note that semantic search is off.

The CLI prints hits only; the `degraded` flag and the note are part of the MCP tools' answers. See
[When semantics is unavailable](configuration.md#when-semantics-is-unavailable).

## Filters

`since`, `until`, `speaker` and `participant` narrow both signals: the lexical queries filter in
SQL, and the semantic search restricts the eligible calls before scoring vectors.

- `speaker` is an exact match on a transcript speaker name; get the canonical spelling from the
  speakers list first, because a wrong name yields an empty result rather than an error.
- **A `speaker` filter drops the lexical titles and notes source**, because `calls_fts` has no speaker column:
  lexical matching then happens in that speaker's sentences only. The semantic side narrows to the calls that speaker
  spoke in, and scores all of their vectors.
- `participant` is a case-insensitive substring of a participant's name or email, and it is
  applied to the summary source too, so a call whose summary matches cannot leak past the filter.
- `until` is inclusive of the given day.

## What a hit contains

| Field | Meaning |
| --- | --- |
| `rank` | 1-based position in this result page |
| `score` | fused RRF score, including the headline boost |
| `semantic_score` | best cosine for this call, `null` when the call was found lexically only |
| `matched` | which signals fired: `lexical`, `semantic`, or both |
| `passages` | up to three transcript excerpts, plus one summary snippet when the title and notes source matched |
| `truncated` | more results exist beyond `limit + offset` |

Passages are the reason `search_calls` often answers "who discussed X" without fetching a
transcript: each one carries the `speakers` who said it. A passage found by words comes with the
surrounding sentences (`context`, two on each side by default); one found by meaning is the stored
chunk as it is. Centers are chosen so their windows do not overlap, so a long call
with three separate discussions of a topic surfaces three distinct spots instead of one repeated
one. When the title and notes source matched, one extra passage with `source: "summary"` carries the
snippet with the matched terms bracketed.

Paging uses `limit` (20 by default) and `offset`.

## Searching inside one call

`search_within_call` answers "where in this call was X discussed". It scopes both signals to a
single call: sentence-level word matching and cosine over that call's chunks only. In `semantic`
mode it has no lexical fallback: without a usable index it returns no passages, degraded. The two sets of
candidates are interleaved before the limit is applied, so a call with many keyword matches cannot
crowd out the semantically relevant passage the embedding work already found.

## Related calls

`find_related_calls` compares whole-summary vectors and returns the nearest neighbours of a call.
Unlike `search_calls`, it applies **no threshold by default**: it returns the top `limit`
neighbours regardless of cosine sign, so anti-correlated calls can appear. Pass `min_score=0` to
drop them. A call without notes or not yet indexed has no summary vector and therefore no
neighbours.

## Performance and cost

- Similarity is computed in-process, so nothing depends on a vector extension being present in the
  system SQLite build. Vectors live in the same database file.
- The vector matrix is decoded once per index version and cached per connection, not per query, but
  the whole eligible corpus is held in memory while a query runs — corpus size shows up as process
  memory.
- Cache invalidation is cross-process: a long-lived MCP server notices an index pass done by the
  service without a restart.
- A query embedding is requested once and cached by (query, model) with a 2000-row FIFO cap, so
  repeated or paged queries cost nothing extra at the provider.

## Tuning

Relevance constants are code, not configuration: the content floor, the headline gate and the
headline boost live in `src/core/queries.ts` with the measurements that produced them. Per query
you can still change `min_score`, `mode`, `limit`, `offset` and `context`. If a query returns
nothing, the useful order is: check the call has notes and is indexed (`meet-assistant status`), lower
`min_score`, then narrow with a date or participant filter instead of adding words.

## See also

- [How it works](architecture.md): the pipeline that produces what search reads
- [CLI commands](cli.md): `search` flags
- [MCP server](mcp.md): `search_calls`, `search_within_call`, `find_related_calls`
- [Troubleshooting](troubleshooting.md): when search behaves unexpectedly
