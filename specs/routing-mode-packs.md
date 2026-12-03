# Spec: burn-rate и mode-паки в роутинге пула

## SPEC

### Objective

Добавить планировщику пула Codex-аккаунтов два измерения, которых не хватает
однофакторным стратегиям: **скорость сгорания квоты** (burn-rate по истории
сэмплов) и **взвешенный скоринг с именованными наборами весов** (mode-паки,
идея OmniRoute). Уже существующие `quotaHighFirst` (headroom) и
`expirySoonFirst` остаются; новые стратегии строятся поверх тех же сигналов.

Данные: `quota-history.json` уже пишет 288 сэмплов на аккаунт
(`Sample { timestamp, hourly_left, weekly_left, provider }`) — корм для
burn-rate есть, новый сбор вести не надо.

План:

1. **P0 Burn-rate.** Модуль `burn_rate.rs`: EMA (α = 0.3) по потреблению из
   пар соседних сэмплов (prev − next, сброс окна — скачок вверх — не считается
   расходом), нормировка на часы между сэмплами → «пунктов/час» для hourly и
   weekly. `hours_to_exhaustion(headroom, burn)`: None при жёстком покое.
2. **P0 Стратегии.** `survivalFirst` — первым аккаунт с максимальным
   временем до исчерпания (headroom / burn; без движения — «живёт вечно»);
   `scored` — взвешенная сумма нормированных факторов.
3. **P0 Mode-паки.** `settings.scoring_mode` = shipFast | costSaver |
   qualityFirst | reliabilityFirst | chaos (дефолт shipFast). Факторы:
   headroom (min hourly/weekly), weekly-остаток, близость сброса окна,
   burnSafety (медленный расход), дешёвый тариф первым, «про»-тариф первым,
   preferred-аффинити, детерминированный джиттер по id (chaos). Пак — карта
   весов; сумма делится на суммарный вес. Сигналов о latency/качестве у
   MelonTools нет — эти факторы OmniRoute не портируем (честно, не
   сargo-cult).
4. **P0 Чистота.** `routing::resolve()` остаётся чистым планировщиком:
   новая `resolve_scored(...)` принимает burn-факторы и scoring_mode;
   `resolve()` = degenerate-вызов. Реальную запись порядка (gateway auth-sync)
   и превью `routing_state` кормим burn-картой из `history::load()`.
5. **P1 Настройка и UI.** Стратегии в пикере + селектор mode-пака (виден при
   `scored`), i18n ru/en, демо-фикстура.
6. **P1 macOS.** Зеркало в `CodexRouting.swift` + UserDefaults
   `codexScoringMode`, пикер, тесты.
7. **P2 Тесты.** EMA и сбросы окна; survival-порядок; веса пакетов (два
   аккаунта меняются местами между costSaver и qualityFirst); chaos —
   детерминирован; resolve() без истории деградирует в headroom-порядок.

### Scope

- `Windows/app/src-tauri/src/burn_rate.rs` (новый), `routing.rs`, `settings.rs`,
  точки вызова (`gateway.rs` auth-sync, `main.rs` routing_state), `ui/`
- `MacOS/app/MelonTools/Codex/CodexRouting.swift` (+ стор настроек, UI, тесты)

### Out of scope

- Факторы, для которых нет сигналов (latency, taskFit, качество ответов).
- Изменения auth-файлов и стратегии движка (`gateway_strategy`).
- Изменение существующих семи стратегий.
