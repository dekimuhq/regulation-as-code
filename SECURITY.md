# Security Policy

This repository contains specification text and conformance vectors — there is no running service here. Still, a flaw in the spec (for example, an evaluation rule that could let an implementation report a false "satisfied") is a security-relevant issue.

## Reporting

Report suspected spec-level vulnerabilities or soundness flaws privately to:

**`security@dekimu.com`**

Please include:

- the affected file and section;
- a description of the flaw and the incorrect behavior it permits;
- a minimal example (manifest + facts + corpus) if applicable.

Please do not open a public issue for soundness flaws until the Steward has had a chance to respond. You should get a human acknowledgement within **3 business days**. We coordinate a fix and disclosure with you on a **90-day window** from the day we acknowledge your report; if we need more time we ask before day 75.

## Report quality

Reports are read by people, so each one needs to be worth a person's time.

- **A reproducible proof of concept is required.** Give the exact version or commit, the steps or a minimal script, what you expected and what happened. A report we cannot reproduce cannot be fixed.
- **AI-assisted research is welcome; unverified output is not.** If a tool or a language model found the issue, you still have to run the proof of concept yourself and confirm it works before you send it.
- **No bulk or unvalidated scanner output.** Raw reports from scanners, dependency checkers or model-generated lists of "possible issues" are closed without a reply. Send one validated issue per report.
- **Theoretical findings need a realistic attack path.** "This pattern is usually unsafe" is not a vulnerability; "this input from this attacker causes this effect here" is.
- Reports that look fabricated, or that repeat unvalidated claims after we have asked for a proof of concept, may be ignored from then on.

