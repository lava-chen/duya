# Grep filter evaluation

Run on Fedora with Node, Rust and the normal project install:

```sh
npm run eval:grep-filter -- /tmp/duya-grep-filter-report.json
```

The driver snapshots tracked regular files in selected Duya source/docs trees
from the checkout (no session data or git internals), fingerprints their exact
contents, and mounts the copy read-only for a real Kernel Actor. Both arms use
the same query, scope and five-result limit; only the optional glob differs.
Three rounds alternate arm order. Gold evidence counts only when a separate
Read confirms the expected text and line. The JSON output includes all ranks,
partial reasons, syscall counts, scanned bytes, tool payload bytes and timings.
This is a controlled **retrieval** test, not a model trial or a token benchmark:
queries and approximate component scopes are supplied by the fixture.

The filter reuses Glob's matcher. A pattern without a slash matches basenames;
a pattern with a slash is relative to the requested directory. The directory
walk prunes branches that cannot match. This borrows the file-filter interface
from [Pi Grep](https://github.com/earendil-works/pi/blob/cf9b1ba2afff889d676cfe76a87357bf5478f171/packages/coding-agent/src/core/tools/grep.ts#L20-L37)
without launching a shell or introducing a second matcher.

## Fedora reference run

321 tracked files from the working tree at baseline `2d61b3281`. Calls and
bytes are medians across three repetitions per arm; ranks were the same in
each repetition. A dash means the correct evidence was absent from the top five.

| Task | Evidence rank, baseline → filtered | Read RPCs, baseline → filtered | Scan bytes, baseline → filtered |
| --- | --- | --- | --- |
| Model command definition | 2 → 2 | 340 → 164 | 2,196,414 → 872,749 |
| Child spawn runtime handoff | — → 1 | 175 → 5 | 1,269,900 → 30,541 |
| Read pagination call | — → — | 140 → 17 | 957,920 → 99,385 |
| Already-narrow control | 2 → 2 | 22 → 22 | 127,384 → 127,384 |

Filtering is not ranking. In the Read pagination task, repeated lines from
other candidate files exhausted the five-line budget. A separate post-hoc
diagnostic kept the same query and filter, shortlisted distinct files, then
read one page per candidate. It recovered the correct file at rank 4 in all
three runs, with four follow-up reads. It did not replace the failed result
in the original comparison. Do not infer model accuracy or token savings from
these tool-level results.
