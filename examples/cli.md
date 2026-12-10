# CLI examples

Build first (`npm run build`), or install the package and use `fcg`.

```bash
# Trim a JSONL agent trace to 4000 tokens and print prompt-ready text
fcg --tokens 4000 trace.jsonl

# Read stdin, print the full JSON report, merge duplicates, cap tool output
cat trace.jsonl | fcg --json --dedupe --kind-budget tool-result=1500

# What would be dropped, and why? Nothing is trimmed.
fcg inspect --tokens 2000 trace.jsonl
fcg inspect --json --tokens 2000 trace.jsonl | jq '.explain[] | .message'

# Fail a pipeline (exit 3) when pinned items alone exceed the budget
fcg --strict --protect-system --tokens 1000 trace.jsonl > prompt.txt

# Check Node.js, the config file and the estimator
fcg doctor
```

Exit codes: `0` success, `1` runtime error, `2` usage/config/input error,
`3` `--strict` overflow.
