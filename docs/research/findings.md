# Research findings

Measurements behind Sentra's choices. Everything was measured on our own app, MilitarySpend (Vite + React), unless a row says otherwise.

Reports: `ml/reports/gui_eval_report.pdf` (click-grounding benchmark) · `ml/reports/infra_report.html` (capacity and unit economics).

## 1. Click grounding: can a small open model replace Sonnet?

Eval: 164 targets on 16 held-out routes, scored by whether the click lands on the target. Training data came only from 39 separate routes.

| System | Overall | Charts/maps | Named labels | Time/step | $/1k steps |
|---|---|---|---|---|---|
| Sonnet 5.5 (`claude -p`, accessibility refs) | **76.8%** | **50%** | 90% | ~4 s | $44.5 |
| Haiku 5.5 | 69.5% | — | — | ~4 s | ~$1.9 |
| UI-Venus-1.5 8B untuned | 71.3% | 38% | 87% | 0.27 s (L40S) | ~$0.08 |
| UI-Venus-1.5 8B tuned (LoRA) | 71.3% | 32% | 91% | 0.25 s | ~$0.08 |
| UI-Venus-1.5 2B untuned | 67.1% | 23% | 90% | 0.08 s | ~$0.03 |
| UI-Venus-1.5 2B tuned | 67.7% | 23% | 91% | 0.08 s | ~$0.03 |
| Qwen3.5-4B tuned (Together) | 61% | 28% | — | Mac MLX | — |
| Fuzzy text match (floor) | 40.2% | — | — | — | $0 |

- **Tuning was not worth it with this data.** The 8B moved +0.0 points (95% CI −4.9 to +4.9; 9 targets fixed, 9 broken), the 2B +0.6. The 8B got worse on charts because training used named-marker instructions while the eval uses visual, position-based ones.
- **The systems complement each other.** A perfect router would hit 86.6%, but routing on instruction text tops out at ≤67%, so routing needs a confidence signal.
- **Spend:** Together $8, RunPod ~$2.85.

## 2. Pricing vs competitors

- QA.tech: ~$1.78/run ($89/mo for 50 credits). QA Wolf: $1 per web run. Momentic: $0 / $500 per month. Octomind is reportedly shut down.
- Ours (hybrid): **~$0.02 per 15-step run**, i.e. 20–100× cheaper per run, plus self-hosting, 15–46× faster clicks than Sonnet, and 93% of Sonnet's click accuracy (8B).
- Weak points: charts/maps accuracy, test authoring and maintenance, triage, and cheap inference is not a moat.

## 3. Infra capacity (Contabo VPS 20: 6 vCPU, 12 GB, ~$8/mo)

Virtual devices are Docker containers (Redroid Android + Playwright browsers). The VPS has no KVM, so VMs and microVMs can't run on it.

| Mode | Best level | Steps/min | p95 task time | RAM per agent | Breaks at |
|---|---|---|---|---|---|
| Separate contexts in one browser | 20 agents | 880 | 7.5 s | ~38 MB | stayed at 100% success to 30, but p95 = 15 s |
| Separate Chromium processes | 13 agents | 980 | 4.2 s | ~78 MB | 30 agents (42% success) |
| One container per agent | 13 agents | 907 | 3.8 s | ~110 MB | 20 agents (81% success) |

- CPU is the bottleneck, not RAM.
- Headed browsers and continuous video both cost 35–60% of throughput. Run headless; record video only on failures.
- Browser infrastructure costs ~$0.000001/step. **Cost is the LLM.**

## 4. Unit economics (estimate; see `ml/step5_infra/analyze.py` for assumptions)

| Setup | $/15-step run | $/verified bug | $/customer/month (3,000 runs) |
|---|---|---|---|
| Replay only | $0.00002 | $0.00004 | ~$1–7 (mostly fixed platform costs) |
| **Hybrid** (80% replay, Haiku, 10% Sonnet, 5% GPU vision) | **$0.019** | $0.04 | **~$59** |
| Haiku every step | $0.029 | $0.06 | ~$87 |
| DeepSeek Flash (priced, not run) | $0.055 | $0.11 | ~$167 |
| Sonnet every step | $0.70 | $1.40 | ~$2,100 |

Hybrid subscription price: **~$197 / $296 / $591 per customer per month at 70 / 80 / 90% margin.**

## Next experiments (planned, not started)

1. Confidence routing: agreement between 2B and 8B (free, offline), then logprob + verifier.
2. Missing-target detection (`[-1,-1]` refusals, near-miss negatives).
3. Instruction translation (Haiku/Sonnet rewrites instructions for the 2B).
4. GPU concurrency (1–20 agents on one L40S).
5. Complete 5–20-step workflows: planner + locator vs Sonnet only.
6. Chart data gap: more chart screens with visual, position-based instructions. This is the biggest accuracy lever.
