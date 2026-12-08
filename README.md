# cold-chain-weather.risk-transform

**Condense custom transform: correlate · window · aggregate · score · recommend.**

Consumes the three input topics and produces `cw.risk.enriched`, which carries three record types:

| `recordType` | Key | When |
|---|---|---|
| `vehicle` | vehicleId | Every closed window per vehicle: position, speed and cargo-temp aggregates, route progress, correlated hazards, risk score + parts, KPIs, recommendation |
| `fleet` | `fleet` | After each batch of windows: vehicles at risk, value at risk, average risk, active hazards |
| `driver-alert` | vehicleId | When a vehicle reaches High: on first reaching it, on escalation, on a new top hazard, or as a periodic reminder |

```
cw.telemetry.raw ─┐
cw.weather.alerts ─┼─►  windowing → correlation → scoring → recommendation  ─►  cw.risk.enriched
cw.fleet.meta ────┘
```

## How it works

1. **Window.** Telemetry is bucketed by event time into tumbling windows per vehicle (default 10 s), closed after the window end plus allowed lateness. Late events are counted (`lateDropped`).
2. **Correlate.** The vehicle's position is snapped to its planned route (from the DB metadata). Each active weather alert is classified as `INSIDE` the hazard radius, `AHEAD` on the route within the lookahead (with an ETA from current speed), or ignored (behind, off-corridor, or expected to clear before arrival).
3. **Score (0–100, explainable).** `weather` (severity × proximity × hazard type, scaled by cargo sensitivity) + `temperature` (distance to the safe range, plus trend °C/min) + `speed` (above the advisory speed for the hazard). The three parts are returned with the score.
4. **Recommend.** Plain-language headline, actions and a driver message; a halt suggestion (the last route waypoint before the hazard) for severe hazards ahead.

5. **Decide (business value).** [`src/business.js`](src/business.js) prices three options per vehicle: PROCEED, SLOW (through the hazard zone at the advisory speed) and HOLD (wait at the safe halt until the hazard ends). Exposure = cargo value × loss rate for the weather level (+ a temperature-excursion term); each option protects a share of it and costs delay time. The best net benefit is recommended and rolled up fleet-wide. These are modelled estimates driven by `rules.business`, not measured outcomes.

Hazard types include `SNOW` (chain/closure guidance). Display units (`rules.display.units`, imperial by default) only affect recommendation text and the dashboard; wire data stays SI.

## Configuration, versioned in git

All business tuning lives in [`config/rules.json`](config/rules.json): window size, lookahead, severity points, proximity factors, cargo sensitivity weight, temperature rules, advisory speeds, risk level cut-offs, alert policy. It has its own `version`.
Every output record carries `pipeline: { transform, version, ruleSet, windowSec, processed… }`, so the dashboard shows exactly which version produced what.

| Variable | Default | Purpose |
|---|---|---|
| `RULES_FILE` | `config/rules.json` | Alternate rule file |
| `TOPIC_TELEMETRY` / `TOPIC_WEATHER` / `TOPIC_META` / `TOPIC_ENRICHED` | `cw.*` | Topic names |
| `GROUP_ID` | `cold-chain-weather.risk-transform` | Consumer group |
| `ETA_TIME_SCALE` | `1` | Demo only: set equal to the simulator's `SIM_SPEEDUP` so ETAs match wall-clock |
| `KAFKA_*`, `HEALTH_PORT` | – | Same as the connectors |

**State & redeploys.** Weather alerts and vehicle metadata are state topics: on every start the transform rewinds them to the earliest retained offset and rebuilds state by replay; telemetry resumes from the committed offset. A new version can therefore be deployed at any time without losing context. (Window state is in memory: the windows in flight at the moment of a restart are lost. Production hardening would persist them.)

## Run & test

```bash
npm install
npm test        # 13 tests: correlation, scoring, windowing, geo
KAFKA_BROKERS=localhost:19092 KAFKA_AUTO_CREATE_TOPICS=true npm start
```

## Rule trace in the logs

Every scored window logs a `RULES FIRED` line per vehicle listing each rule that contributed, with the observed value, the `rules.json` key in brackets and the points it added, for example:

```
correlation: SNOW sev 3 at Grapevine is AHEAD (38 km ahead, eta 25 min); points 45 [severityPoints.3] x 0.8 [proximity eta<=45] x 0.95 [typeWeight.SNOW] = 34.2
temperature: EXCURSION 1.5 C outside 2..8 C; 50 [excursionBase] + 10 [perDegree] x 1.5 = 65.0 pts
score: weather 45 + temperature 65 + speed 8 = 100 -> CRITICAL [levels: ...]
decision: ... options PROCEED net $0, SLOW net $378; best = SLOW
```

The same list is on each vehicle record as `ruleTrace`. Compare it with the dashboard (risk score parts, decision table) to validate a rules or logic change before releasing it. A `DRIVER ALERT RULE` line explains why an alert fired. Controlled by `LOG_EVENTS`.
