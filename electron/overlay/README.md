# Electron-оверлей GenomaMap (миникарта + HUD)

Прозрачные окна поверх игры, которыми управляет Python-хост через
`overlay_state.json`. Окна создаются в `electron/main.js` (режим оверлея),
страницы — в этой папке.

## Файлы

| файл | назначение |
| --- | --- |
| `map.html` / `map.css` / `map.js` | миникарта: кроп `map_file` по `left/top/zoom`, маркеры, тултип, сетка, рамка правки, stats strip (caption/panel, bars/numbers) |
| `hud.html` / `hud.css` / `hud.js` | HUD-панель статов (panel/clean), высота окна подстраивается под контент |

Окна: `frame: false`, `transparent: true`, `alwaysOnTop` (`screen-saver`),
`skipTaskbar`, `focusable: false`, без тени. Окно карты — `size x (size + caption)`,
HUD — `width x` измеренная высота.

## Состояние (`overlay_state.json`, пишет Python каждые ~200 мс)

```jsonc
{
  "launcher_visible": true,
  "map": {
    "visible": true, "x": 100, "y": 100, "size": 360, "caption": 24,
    "map_file": "C:/.../maps/gateway.jpg", "left": 0.0, "top": 0.0, "zoom": 1.0,
    "edit": false, "grid": true,
    "markers": [{"fx":0.5,"fy":0.4,"name":"...","dino":"...","grow":80,"self":false}],
    "stats": [{"key":"health","label":"Здоровье","short":"HP","color":"#ff6b81","value":0.78}],
    "show_stats": true, "position": "caption|panel", "style": "bars|numbers"
  },
  "hud": {
    "visible": true, "x": 20, "y": 600, "width": 240, "style": "panel|clean",
    "values": {"health":0.78,"stamina":0.62,"thirst":null,"hunger":null},
    "stats": {"health":true,"stamina":true,"thirst":false,"hunger":false}
  },
  "game_only": false, "game_active": true, "server_online": true
}
```

`markers[].fx/fy` — доли изображения карты (0..1), `value` — 0..1 или `null`.
`map_file` может быть абсолютным путём или именем из `maps/`.

## Геометрия (`overlay_geom.json`, пишет Electron)

```json
{"map":{"x":120,"y":140,"size":360,"caption":24},
 "hud":{"x":40,"y":560,"width":240,"height":100}}
```

`size` — сторона квадратной карты; окно карты `size x (size + caption)`.
Пишется атомарно, только при изменении, при старте и после drag/resize.

## Поведение окон

- Карта: click-through (`setIgnoreMouseEvents(true, {forward:true})`), пока
  `map.edit != true`. В правке окно интерактивно: перетаскивание за карту,
  ручка в правом нижнем углу меняет размер (через IPC, 180..900 px).
- HUD: click-through, пока не `launcher_visible && !map.edit`; когда лаунчер
  видим — HUD можно таскать мышью.
- Лаунчер: закрытие (Esc/X) не завершает приложение, окно скрывается, а
  Python получает `{"cmd":"set_launcher_visible","args":{"value":false}}`
  (TCP `ipc_port`, иначе атомарный `launcher_cmd.json`). `launcher_visible`
  в состоянии показывает/скрывает окно.
- Процесс живёт, пока Python обновляет `overlay_state.json`. Если файл
  пропал или не обновлялся > 5 с (после первого успешного чтения) — выход.
  Проверка устаревания `launcher_state.json` в режиме оверлея отключена.

## CLI и single-exe

```
electron.exe . --state <json> --cmd <json> --preview <png>
              [--overlay <json>] [--geom <json>] [--base <dir>]
              [--backend <exe>] [--splash <html>] [--log <txt>] [--no-splash]
```

- `--overlay` — путь состояния (по умолчанию `<base>/overlay_state.json`).
- `--base` — папка данных (`%LOCALAPPDATA%\GenomaMap\TheIsleMinimap` в
  packaged-сборке, корень проекта в dev).
- `--backend <exe>` (или packaged-сборка без внешнего `--state/--overlay`)
  запускает Python-бэкенд:
  `<exe> --backend-only --base <dir> --overlay <path> --state <path> --cmd <path> --preview <path>`
  с `GENOMAMAP_BACKEND_ONLY=1`; при выходе Electron отправляет `quit` и
  завершает процесс бэкенда. В dev-режиме (Python сам запускает Electron)
  бэкенд не запускается.

## Проверка вручную

1. `node tools/mock_python.mjs`-подобный писатель состояния (см. отчёт
   task-10) или реальный Python-бэкенд.
2. Запустить Electron с `--no-sandbox --user-data-dir=<tmp> --overlay <tmp>\overlay_state.json --geom <tmp>\overlay_geom.json --log <tmp>\log.txt`.
3. В логе: `overlay armed`, `overlay map click-through=true`, `overlay hud click-through=false`,
   `overlay geom written`. `map.edit=true` переключает карту в интерактив
   (`click-through=false`), `launcher_visible=false` скрывает лаунчер.
