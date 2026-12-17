# Electron-оверлей GenomaMap (миникарта + HUD)

Прозрачные окна поверх игры, которыми управляет Python-хост через
`overlay_state.json`. Окна создаются в `electron/main.js` (режим оверлея),
страницы — в этой папке.

## Файлы

| файл | назначение |
| --- | --- |
| `map.html` / `map.css` / `map.js` | миникарта: кроп `map_file` по `left/top/zoom`, маркеры, тултип, сетка, рамка правки, stats strip (caption/panel, bars/numbers) |
| `hud.html` / `hud.css` / `hud.js` | HUD-панель статов (panel/clean), высота окна подстраивается под контент |
| `killfeed.html` / `killfeed.css` / `killfeed.js` | килл-фид (panel/clean, красный неон): строки killer → victim, опции show_dino/show_growth, death/self/friend; высота окна по контенту, пустой фид скрывает окно |
| `editor.html` / `editor.css` / `editor.js` | полноэкранный GUI-редактор геометрии: затемнение с «окнами» под карту/HUD, рамки, 8 ручек карты и 4 ручки HUD, перетаскивание реальных окон, «Готово»/Esc |

Окна: `frame: false`, `transparent: true`, `alwaysOnTop` (`screen-saver`),
`skipTaskbar`, `focusable: false`, без тени. Окно карты — `size x (size + caption)`,
HUD — `width x` измеренная высота. Окно редактора — на весь work area
первичного дисплея, topmost, интерактивное.

## Состояние (`overlay_state.json`, пишет Python каждые ~200 мс)

```jsonc
{
  "launcher_visible": true,
  "editor": {"open": false},
  "map": {
    "visible": true, "x": 100, "y": 100, "size": 360, "caption": 24,
    "map_file": "C:/.../maps/gateway.jpg", "left": 0.0, "top": 0.0, "zoom": 1.0,
    "edit": false, "big_map": false,
    "follow": true,
    "hotkeys": {"follow":"F1","zoom_out":"F2","zoom_in":"F3","big_map":"M"},
    "grid": true,
    "self": {
      "steamId":"7656119...","name":"Nick","dino":"Омнираптор","species":"omniraptor",
      "grow":78,"growth":78,"kind":"omni","kind_long":"omnivore",
      "vitals":{"health":0.78,"stamina":0.62,"thirst":null,"hunger":null}
    },
    "parking": {
      "state":"idle|starting|countdown|saving|done|error",
      "seconds":0,"message":"","busy":false,
      "dinoClass":"Allosaurus","grow":78
    },
    "markers": [{"fx":0.5,"fy":0.4,"name":"...","dino":"...","grow":80,"self":false,
                 "steamId":"7656119...","kind":"carn","kind_long":"carnivore","vitals":null}],
    "selected": {
      "steamId":"7656119...","name":"Nick","dino":"Аллозавр","species":"allosaurus",
      "growth":74,"kind":"carn","kind_long":"carnivore",
      "kills":12,"deaths":3,"kd":4.0,"playtime":"12 ч","top_species":"Аллозавр",
      "topSpecies":[{"dino":"Аллозавр","minutes":320,"kills":9}],
      "self":false,"teleport":{"state":"idle","error":""}
    },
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
 "hud":{"x":40,"y":560,"width":240,"height":100},
 "killfeed":{"x":1576,"y":838,"width":320}}
```

`size` — сторона квадратной карты; окно карты `size x (size + caption)`.
`killfeed` появляется только когда окно килл-фида существует (x/y/width; высоту
Electron измеряет сам). Пишется атомарно, только при изменении, при старте и
после drag/resize.

## Поведение окон

- Карта: click-through (`setIgnoreMouseEvents(true, {forward:true})`), пока
  `map.edit != true` и редактор закрыт. `map.edit=true` — режим просмотра
  (F9): окно интерактивно, но **не двигается**; drag мышью панорамирует вид,
  колесо зумит. Изменение вида уходит хосту командой
  `{"cmd":"set_view","args":{"left":0.299,"top":0.202,"zoom":4.16}}`
  (полная тройка, авторитетно; колесо/пан сохраняют точку под курсором).
  Геометрию окна меняет только GUI-редактор.
- HUD: всегда click-through (вне GUI-редактора не ловится мышью и не
  двигается; позицию/ширину задаёт только редактор).
- Лаунчер: закрытие (Esc/X) не завершает приложение, окно скрывается, а
  Python получает `{"cmd":"set_launcher_visible","args":{"value":false}}`
  (TCP `ipc_port`, иначе атомарный `launcher_cmd.json`). `launcher_visible`
  в состоянии показывает/скрывает окно.
- `genoma:minimize` (preload `minimize()`) сворачивает лаунчер.
- `genoma:quit` шлёт `quit` хосту, закрывает оверлей/редактор/лаунчер, убивает
  дерево процессов бэкенда и выходит; через 1.8 с — жёсткий `app.exit(0)`.
- Процесс живёт, пока Python обновляет `overlay_state.json`. Если файл
  пропал или не обновлялся > 5 с (после первого успешного чтения) — выход.
  Проверка устаревания `launcher_state.json` в режиме оверлея отключена.

## Статы под картой

Окно карты всегда `size x (size + extra)`, где `extra` измеряет рендерер:

- `caption`: полоса 24 px **без плашки и тени** (прозрачная), пунктир-статы
  в 2 строки: строка «метка + процент», под ней «кружок + скруглённая полоса»;
  кружок стоит ровно у начала полосы;
- `panel`: панель **под картой** (не поверх), сетка 2×2, у каждого стата кружок
  у начала полосы, подпись и процент; окно становится выше на измеренную
  высоту панели (`overlay:map-extra`), нижняя часть не обрезается.

Тень под картой убрана (`.map-view` без `box-shadow`), кромка чистая.

## Килл-фид (`killfeed`)

Отдельное прозрачное окно, которым Python управляет через top-level
`killfeed` в `overlay_state.json`:

```jsonc
"killfeed": {
  "visible": true, "x": 1576, "y": 838, "width": 320,
  "style": "panel",           // или "clean" (без плашки/фона)
  "show_dino": true,          // показывать имена динозавров
  "show_growth": true,        // показывать проценты роста (int 0..100)
  "entries": [                // newest first, до 8 (backend фильтрует)
    {"id":1,"killer":"Aurora","victim":"Фантом",
     "killer_dino":"Аллозавр","victim_dino":"Тираннозавр",
     "killer_growth":74,"victim_growth":null,
     "death":false,"self":false,"friend":false}
  ]
}
```

- Окно `width x` измеренная высота, `transparent/frameless/alwaysOnTop/skipTaskbar/focusable:false`;
  всегда click-through (геометрию задаёт только GUI-редактор).
- Высота считается в рендерере после `document.fonts.ready` + двойного
  `requestAnimationFrame` как `ceil(root.getBoundingClientRect().height) + 2`
  (запас на сабпиксели/шрифты) и присылается в main на каждый рендер/смену
  ширины/стиля/записей. Main применяет измеренную высоту **сразу**, даже если
  активен lock геометрии (измерение авторитетно), клампит 24..1200 и никогда не
  оставляет меньшую устаревшую высоту — поэтому последняя строка не
  перекрывается и не обрезается (проверено на 1/3/5/8 записях, panel/clean,
  ширинах 220..500).
- Показывается при `visible=true` **и** наличии `entries`; пустой фид скрывает окно
  (окно при этом остаётся, чтобы геометрия не прыгала).
- При `editor.open=true` окно существует даже с 0 записей: рендерер рисует
  placeholder «НЕТ УБИЙСТВ», редактор двигает/ресайзит эту панель (в payload
  приходит `editor_open`). Когда редактор закрывается, а записей по-прежнему
  нет — окно снова скрывается (и `editor.open=false` приходит от хоста).
- `death` — строка краснее, X-иконка + victim (killer может быть `""`);
  `self` — подсветка строки и циановый маркер; `friend` — янтарный маркер.
  Имена/дино обрезаются с ellipsis, переносов/overflow нет; RU-имена динозавров
  рендерятся как есть (без перевода).
- Редактор: панель `killfeed` — перетаскивание, ручки `w`/`e` меняют ширину
  (220..600), высота всегда по контенту; в `overlay_geom.json` пишется
  `{"killfeed":{"x","y","width"}}` (атомарно, дебаунс 80 мс).

## Акцентные цвета панелей

Top-level `colors` в `overlay_state.json` (строго `#rrggbb`, в нижнем регистре;
невалидное значение → дефолт):

```jsonc
"colors": {"hud": "#a855f7", "map_stats": "#a855f7", "killfeed": "#ff4d5e"}
```

- `map_stats` — рамка/свечение панели статов карты (panel-режим);
  `hud` — рамка/свечение и подложка полос HUD-панели; `killfeed` — рамка/
  свечение фида, стрелки, маркеры и тонировка подписей.
- Death-строки остаются красными (не перекрашиваются), self — циановый маркер,
  friend — янтарный. Передаётся рендерерам полями `stats_color` (map),
  `color` (hud/killfeed) и CSS-переменными `--stats-*` / `--accent-*`;
  main валидирует hex и подставляет дефолты.

## GUI-редактор (`editor.open`)

## Большая карта (`map.big_map`): 3 колонки

При `map.big_map=true` окно карты разворачивается на весь work area первичного
дисплея (0,0 1920x1032): topmost, focusable/интерактивное (click-through
выключен), HUD и килл-фид принудительно скрываются, чтобы не оказаться над
затемнением. Рендерер рисует тёмный полупрозрачный backdrop и раскладывает
сетку `320px | 1fr | 286px` с отступом 20 px:

- **слева «ИНФО О ДИНО»** — карточка всегда видна. По умолчанию свой дино:
  картинка `https://www.genoma-evrima.ru/images/dinos/<species>.png` (SVG-силуэт
  carn/herb/omni как фоллбек), ник, RU-дино, рост %, тип, 4 полосы
  HP/стамина/вода/еда из `map.self.vitals` (`null` → «—») и подсказка
  «Нажмите на союзника, чтобы посмотреть его характеристики». Клик по союзнику
  (маркеру или карточке-кластеру) шлёт `select_friend{steamId}` и заменяет
  карточку данными `map.selected` (kills/deaths/KD/playtime, топ-вид, кнопка
  «Телепорт к союзнику» → `teleport_friend{steamId}`, статусы
  `map.selected.teleport` idle/sent/error); у союзника vitals `null` → «—».
  Через 60 секунд (счётчик) карточка возвращается к своему дино; клик по своему
  маркеру/лейблу «Вы» возвращает сразу. Оба возврата шлют `clear_selected`.
- **в центре карта** — квадрат максимально возможного размера (ограничен
  высотой колонки и областью статов; пересчитывается на resize/эмуляции
  1920x1080 и 1440x900), под ним — прежняя панель статов.
- **справа «НАСТРОЙКИ»** — «СЛЕЖЕНИЕ [F1]» (отражает `map.follow`, шлёт
  `toggle_follow`), «− [F2]» / «+ [F3]» (`zoom_out`/`zoom_in`),
  «[M] — закрыть». Хоткеи из `map.hotkeys`, фоллбек F1/F2/F3/M.

Сохранение динозавра (парковка):
- под виталиями своей карточки — кнопка «Сохранить динозавра» (только для своего
  дино; скрыта на карточке союзника и disabled в `busy`/starting/countdown/saving);
- клик открывает модальное подтверждение «Сохранить динозавра?» с текстом
  «Динозавр будет сохранён в слот. Не двигайтесь 20 секунд, иначе сохранение
  отменится.» и кнопками «Сохранить» / «Отмена»; подтверждение шлёт `save_dino`,
  модалка перекрывает карту (клики в неё не проходят), Esc/«Отмена» закрывают;
- прогресс в левой карточке по `map.parking`: starting «Подготовка…»,
  countdown — крупные секунды + «Не двигайтесь!» + «Отменить» (`cancel_save_dino`),
  saving «Сохраняем…», done — зелёное «Сохранён: <dinoClass> · рост N%» с
  авто-скрытием через ~5 с, error — красный текст `message` **дословно** +
  «Повторить». Ошибка «Отменено» (ответ backend на cancel) трактуется как
  отмена: плашка скрывается, кнопка сохранения снова активна.

Подписи на карте (только в big_map):
- над своим маркером — лейбл «Вы» (циановая рамка), клик возвращает свою
  карточку;
- над союзником — 2 строки: ник + дино. Если 2+ союзников в одной точке/рядом
  (порог 82 px) — **одна** карточка-список строк «ник / дино»; клик по строке
  выбирает этого союзника, клик по одиночному лейблу — его владельца;
- лейблы кликабельны, стабильны (перестраиваются только при смене маркеров/
  вида), прижимаются к краям карты и разводятся по вертикали, чтобы не
  перекрываться; за пределами карты/в обычном режиме скрыты.

При выходе из big_map окно возвращается к обычной геометрии/размеру, HUD и
килл-фид снова показываются по state. Полноэкранные bounds **не** попадают в
`overlay_geom.json`: Electron продолжает писать нормальные `x/y/size`
(переход big↔normal применяется сразу, игнорируя lock геометрии; трекинг
размеров карты блокируется пока big активен). Ховер-тултипы маркеров остались
(у своего — строка «Это ты»).

Лаунчер по кнопке «Редактировать GUI» шлёт команду `edit_gui`; Python ставит
`editor.open=true` и `launcher_visible=false`. Electron создаёт полноэкранное
прозрачное окно `GenomaMap Editor` (work area первичного экрана):

- затемнение `rgba(4,2,9,0.46)` с тонкой сеткой, вырезанное по прямоугольникам
  живых окон карты и HUD — они остаются видны в полную яркость;
- рамка и подпись (`КАРТА 432 px`, `HUD 272 px`) вокруг каждого окна;
- карта: 8 ручек (`n,s,e,w,ne,nw,se,sw`). Тяга любой ручки меняет размер
  равномерно (квадрат + фиксированная нижняя область: caption 24 px или
  измеренная высота панели статов), противоположный край/угол остаётся на
  месте; углы — по диагонали (среднее dx/dy), стороны — по перпендикуляру.
  Диапазон 180..900 px;
- HUD: ручки `w`/`e` меняют ширину (160..520 px) с якорем на противоположном
  краю; `n`/`s` просто перемещают панель (высота следует за контентом);
- перетаскивание внутри рамки двигает реальное окно; всё применяется сразу
  через `editor:set-bounds` → `setBounds` реального `BrowserWindow`, позиции
  ограничиваются work area;
- на каждом шаге/в конце main пишет `overlay_geom.json` (дебаунс 80 мс);
  state→bounds синхронизация не откатывает правку (lock 700 мс после
  локального изменения + проверка фактических bounds);
- поверх окон: карточка «Редактор GUI», подсказка «Перетащите карту/HUD за края
  или ручки», «Esc — закрыть», кнопка «Готово»; внизу — строка статуса
  (`HUD · 272 px · x 470 · y 624`);
- «Готово»/Esc/Alt+F4 закрывают окно редактора, шлют
  `{"cmd":"set_editor_open","args":{"value":false}}` и оставляют приложение
  живым. После локального закрытия редактор **не** переоткрывается устаревшим
  `editor.open=true`: флаг снимается только явной командой `edit_gui` /
  `set_editor_open{value:true}` из лаунчера (проверено двойным закрытием);
  когда хост присылает `editor.open=false` (или `launcher_visible=true` —
  Python сам закрывает редактор), окно уничтожается, click-through и лаунчер
  возвращаются по состоянию;
- пока редактор открыт, карта и HUD click-through (ввод у редактора),
  лаунчер принудительно скрыт, даже если хост ещё пишет `launcher_visible=true`.

Расширение (например, kill feed): добавить окно `killWin` и дескриптор панели
в `editorPayload()` (`id`, `x`, `y`, `width`, `height`, `square`, `handles`,
границы) — редактор рисует панели из списка `panels`, а `applyEditorPanelBounds`
применяет `setBounds` к окну с этим `id`.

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
   (`click-through=false`), `launcher_visible=false` скрывает лаунчер,
   `editor.open=true` — `editor shown [...]` и `editor commit {...}` на каждое
   действие в редакторе.
