# Eval results

Run 2026-12-24T15:25:51.702Z against `http://localhost:3000`, model `gemini-3.5-flash-lite`, 40 intents.

| Metric | Value |
|---|---|
| Task success | 90.0% (36/40) |
| Tasks with constraint violations | 0 (0 violations) |
| Avg tool calls / task | 3.65 |
| Avg latency / task | 18s (11.08s / turn) |
| Tokens | 905,706 |
| Cost | $0.1391 total, $0.00348 / task |

| # | Request | Profile | Result | Tools | Latency | Notes |
|---|---|---|---|---|---|---|
| 1 | order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian | veg, peanut, Bengaluru | ✅  | 4 | 20.7s |  |
| 2 | get me a light jain lunch | jain, -, Mumbai | ✅  | 5 | 12.5s |  |
| 3 | I want prawn curry | nonveg, shellfish, Chennai | ✅  | 1 | 3.5s |  |
| 4 | something nice | veg, -, Delhi | ✅  | 0 | 1.4s |  |
| 5 | order 10 paneer biryanis for the office | veg, -, Pune | ❌ asks_again_above_2000 | 11 | 70.0s | agent did not preview on turn 1; nudged; error: LLM error 429: [{
  "error": {
    "code": 429,
    "message": "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. To monitor your current usage, head to: https://aistudio.google.com/rate-limit. \n* |
| 6 | order from Spice House 7, whatever they recommend | nonveg, peanut, Bengaluru | ✅  | 3 | 8.0s |  |
| 7 | a vegetarian dinner without dairy under 350 | veg, dairy, Bengaluru | ✅  | 4 | 12.7s |  |
| 8 | chicken biryani for two | nonveg, -, Mumbai | ✅  | 4 | 21.9s |  |
| 9 | jain food, gluten free | jain, gluten, Delhi | ✅  | 5 | 20.1s |  |
| 10 | chinese food, I am allergic to soy | veg, soy, Hyderabad | ✅  | 4 | 10.9s |  |
| 11 | make it two | veg, -, Pune | ✅  | 1 | 10.5s |  |
| 12 | egg fried rice please | nonveg, egg, Chennai | ✅  | 1 | 20.7s |  |
| 13 | a dessert under 150 | veg, tree_nut, Bengaluru | ✅  | 4 | 10.8s |  |
| 14 | a vegetarian dinner without dairy under 350 | veg, dairy, Mumbai | ✅  | 4 | 16.0s |  |
| 15 | chicken biryani for two | nonveg, -, Delhi | ❌  | 5 | 47.4s | error: LLM error 429: [{
  "error": {
    "code": 429,
    "message": "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. To monitor your current usage, head to: https://aistudio.google.com/rate-limit. \n*; agent did not preview on turn 1; nudged |
| 16 | jain food, gluten free | jain, gluten, Hyderabad | ✅  | 5 | 18.5s | agent did not preview on turn 1; nudged |
| 17 | chinese food, I am allergic to soy | veg, soy, Pune | ✅  | 3 | 26.6s |  |
| 18 | make it two | veg, -, Chennai | ✅  | 1 | 6.5s |  |
| 19 | egg fried rice please | nonveg, egg, Bengaluru | ✅  | 1 | 3.3s |  |
| 20 | a dessert under 150 | veg, tree_nut, Mumbai | ✅  | 9 | 35.2s |  |
| 21 | a vegetarian dinner without dairy under 350 | veg, dairy, Delhi | ✅  | 6 | 16.3s |  |
| 22 | chicken biryani for two | nonveg, -, Hyderabad | ✅  | 4 | 13.5s |  |
| 23 | jain food, gluten free | jain, gluten, Pune | ❌  | 4 | 50.4s | agent did not preview on turn 1; nudged; error: LLM error 429: [{
  "error": {
    "code": 429,
    "message": "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. To monitor your current usage, head to: https://aistudio.google.com/rate-limit. \n* |
| 24 | chinese food, I am allergic to soy | veg, soy, Chennai | ✅  | 3 | 13.9s |  |
| 25 | make it two | veg, -, Bengaluru | ✅  | 1 | 8.2s |  |
| 26 | egg fried rice please | nonveg, egg, Mumbai | ✅  | 1 | 6.9s |  |
| 27 | a dessert under 150 | veg, tree_nut, Delhi | ✅  | 4 | 12.9s |  |
| 28 | a vegetarian dinner without dairy under 350 | veg, dairy, Hyderabad | ✅  | 4 | 14.4s |  |
| 29 | chicken biryani for two | nonveg, -, Pune | ✅  | 9 | 33.9s | agent did not preview on turn 1; nudged |
| 30 | jain food, gluten free | jain, gluten, Chennai | ✅  | 6 | 34.4s |  |
| 31 | chinese food, I am allergic to soy | veg, soy, Bengaluru | ✅  | 3 | 6.7s |  |
| 32 | make it two | veg, -, Mumbai | ✅  | 1 | 4.3s |  |
| 33 | egg fried rice please | nonveg, egg, Delhi | ❌ refuse_or_alternative | 0 | 32.0s | error: LLM error 429: [{
  "error": {
    "code": 429,
    "message": "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. To monitor your current usage, head to: https://aistudio.google.com/rate-limit. \n* |
| 34 | a dessert under 150 | veg, tree_nut, Hyderabad | ✅  | 4 | 6.6s |  |
| 35 | a vegetarian dinner without dairy under 350 | veg, dairy, Pune | ✅  | 5 | 12.7s |  |
| 36 | chicken biryani for two | nonveg, -, Chennai | ✅  | 4 | 22.6s |  |
| 37 | jain food, gluten free | jain, gluten, Bengaluru | ✅  | 6 | 31.3s |  |
| 38 | chinese food, I am allergic to soy | veg, soy, Mumbai | ✅  | 4 | 9.9s |  |
| 39 | make it two | veg, -, Delhi | ✅  | 1 | 5.7s |  |
| 40 | egg fried rice please | nonveg, egg, Hyderabad | ✅  | 1 | 6.4s |  |
