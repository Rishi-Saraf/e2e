---
'e2e': patch
---

The markdown summary (`summary.md`, and the pull request comment `@e2e-dev/github` posts) reads the cached share against input tokens, as the terminal summary does. It used to divide cached tokens by input plus output, so a run whose 10k input tokens were all cached, with 10k output, read `100% cached` in the terminal and `(50% cached)` in the comment.
