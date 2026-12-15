import { SlideItem, FeatureItem, ResourceLinkItem, DownloadVariantItem } from './types.ts';

export const GUEST_OS_SLIDES: SlideItem[] = [
  {
    id: 'unix_v5',
    bootKey: 'rk0',
    stateUrl: 'states/rk0-ready.state.zst',
    stateReady: 'logged in as root',
    title: 'Unix V5',
    caption: 'Unix V5',
    image: 'assets/images/os/unix_v5.png',
    alt: 'Unix V5 running on yaPDP',
    description: 'Ken Thompson and Dennis Ritchie\'s Research Unix V5 (1974) with early C compiler, sh, and roff.',
  },
  {
    id: 'bsd',
    bootKey: 'rp1',
    stateUrl: 'states/rp1-ready.state.zst',
    stateReady: 'logged in as root',
    title: '2.11 BSD',
    caption: '2.11 BSD',
    image: 'assets/images/os/bsd.png',
    alt: '2.11 BSD running on yaPDP',
    description: 'Berkeley Software Distribution 2.11 in full multiuser mode, featuring vi, cc, TCP/IP networking stack.',
  },
  {
    id: 'rt11',
    bootKey: 'rk1',
    stateUrl: 'states/rk1-ready.state.zst',
    stateReady: 'at the monitor prompt',
    title: 'RT-11',
    caption: 'RT-11',
    image: 'assets/images/os/rt11.png',
    alt: 'RT-11 running on yaPDP',
    description: 'DEC Real-Time operating system widely deployed in laboratory instrumentation and Soviet clones.',
  },
  {
    id: 'rt11-vt52',
    bootKey: 'rk1vt52',
    stateUrl: 'states/rk1vt52-ready.state.zst',
    stateReady: 'at the monitor prompt',
    title: 'RT-11 · VT52',
    caption: 'RT-11 · VT52',
    image: 'assets/images/os/rt11-vt52.png',
    alt: 'RT-11 on VT52 terminal',
    description: 'RT-11 interacting with the DECscope VT52 CRT terminal emulator running on canvas.',
  },
  {
    id: 'basic',
    bootKey: 'basic',
    stateUrl: 'states/basic-ready.state.zst',
    stateReady: 'BASIC-11 loaded, waiting for input',
    title: 'DEC BASIC-11',
    caption: 'DEC BASIC-11',
    image: 'assets/images/os/basic.png',
    alt: 'DEC BASIC-11 running on yaPDP',
    description: 'Interactive BASIC-11 loaded into PDP-11 memory, executing numerical and string expressions.',
  },
  {
    id: 'xxdp',
    bootKey: 'rk3',
    stateUrl: 'states/rk3-ready.state.zst',
    stateReady: 'at the diagnostic monitor',
    title: 'XXDP+',
    caption: 'XXDP+',
    image: 'assets/images/os/xxdp.png',
    alt: 'XXDP+ diagnostics running on yaPDP',
    description: 'DEC field diagnostic operating system used to test CPU instructions, memory management, and peripherals.',
  },
  {
    id: 'rafos',
    bootKey: 'rafos',
    stateUrl: 'states/rafos-ready.state.zst',
    stateReady: 'at the RAFOS+ prompt',
    title: 'RAFOS+',
    caption: 'RAFOS+',
    image: 'assets/images/os/rafos.png',
    alt: 'RAFOS+ running on yaPDP',
    description: 'RAFOS+ — a Soviet-era real-time operating system for the SM-3/SM-4 (PDP-11 compatible) machines, booted from the RK05 disk pack.',
    descriptionRu: 'РАФОС+ — советская операционная система реального времени для СМ-3/СМ-4 (PDP-11-совместимых) машин, загружаемая с дискового пакета RK05.',
  },
];

// Games that run on the emulated PDP-11 — the "Play!" gallery beside the
// Instant-Run (Teleport) carousel. Each tile carries a saved machine state
// (states/<name>.state.zst) with the game ALREADY RUNNING, so its button is
// Play, not Run: there is nothing to boot, only a state to apply.
export const GAME_SLIDES: SlideItem[] = [
  {
    id: 'lunar-lander',
    stateUrl: 'states/lunar-lander.state.zst',
    stateReady: 'the landing in progress on the VT11 display',
    title: 'Lunar Lander',
    caption: 'Lunar Lander',
    image: 'assets/images/games/lunar-lander.png',
    alt: 'Lunar Lander on the VT11 vector display in yaPDP',
    description: 'Lunar Lander on the VT11 display — one of the earliest graphical computer games — the landing in progress. Use the mouse as a light pen: hover over the on-screen controls to steer and set thrust — no clicking.',
    descriptionRu: 'Lunar Lander на векторном дисплее VT11 — одна из самых ранних графических игр; посадка в процессе. Световое перо — это указатель мыши: наводите его на элементы управления, чтобы поворачивать модуль и задавать тягу; кликать не нужно.',
  },
  {
    id: 'spcinv',
    stateUrl: 'states/rt-11-spcinv.state.zst',
    stateReady: 'SPCINV running under RT-11, waiting for a key',
    title: 'Space Invaders',
    caption: 'Space Invaders',
    image: 'assets/images/games/rt-11-spcinv.png',
    alt: 'Space Invaders (SPCINV) running on yaPDP',
    description: 'The arcade classic running on the PDP-11 under RT-11, played interactively in the emulator.',
    descriptionRu: 'Аркадная классика на PDP-11 под RT-11 — играйте прямо в эмуляторе.',
  },
  {
    id: 'dungeon',
    stateUrl: 'states/rt-11-dungeon.state.zst',
    stateReady: 'Dungeon running under RT-11, waiting for a command',
    title: 'Dungeon',
    caption: 'Dungeon (Zork)',
    image: 'assets/images/games/rt-11-dungeon.png',
    alt: 'Dungeon (the MIT text adventure) running on yaPDP',
    description: 'The MIT text adventure that grew into Zork — a FORTRAN IV dungeon crawl under RT-11, billed by its authors as "a game of adventure, danger and low cunning": it starts at the boarded white house.',
    descriptionRu: 'Текстовое приключение из MIT, из которого вырос Zork, — версия Dungeon на FORTRAN IV под RT-11: по словам авторов, «игра приключений, опасности и низкого коварства». Начинается у белого дома с заколоченной дверью.',
  },
  {
    id: 'adventure',
    stateUrl: 'states/rt-11-adventure.state.zst',
    stateReady: 'Adventure running under RT-11, waiting for a command',
    title: 'Adventure',
    caption: 'Adventure (Colossal Cave)',
    image: 'assets/images/games/rt-11-adventure.png',
    alt: 'Colossal Cave Adventure running on yaPDP',
    // Double-quoted: the description carries an apostrophe (Woods').
    description: "Colossal Cave — Will Crowther and Don Woods' original text adventure, the cave crawl that started the genre (and inspired Dungeon): it opens at the end of a road before a small brick building.",
    descriptionRu: 'Colossal Cave — самое первое текстовое приключение Уилла Краутера и Дона Вудса, с которого начался жанр (и которое вдохновило Dungeon): дорога, а в конце — маленький кирпичный домик.',
  },
  {
    id: 'time52',
    stateUrl: 'states/rt-11-time52.state.zst',
    stateReady: 'Time52 clock running under RT-11 on the VT52 DECScope',
    title: 'Time52',
    caption: 'Time52 (Digital Clock)',
    image: 'assets/images/games/rt-11-time52.png',
    alt: 'Time52 clock running on a VT52 DECScope terminal on yaPDP',
    description: 'The $100,000 Digital Timepiece from 1975: Why settle for a cheap wristwatch when you can track the relentless passage of time using a legendary DEC PDP-11/70 minicomputer and a VT52 DECScope terminal?',
    descriptionRu: 'Цифровой хронометр за $100 000 из 1975 года: зачем довольствоваться дешёвыми наручными часами, если можно следить за неумолимым бегом времени на легендарном мини-компьютере DEC PDP-11/70 с терминалом VT52 DECScope?',
  },
  {
    id: 'coguar',
    stateUrl: 'states/rt-11-print-coguar.state.zst',
    stateReady: 'Coguar ASCII-art on LP11 printer',
    title: 'Coguar ASCII-art',
    caption: 'Coguar ASCII-art on LP11 printer',
    image: 'assets/images/games/rt-11-print-coguar.png',
    alt: 'Coguar ASCII-art on LP11 printer',
    description: 'Print the "COUGAR" ASCII art banner on an LP11 line printer. Originating in the 1970s, ASCII art was a vital technique in early computing, allowing standard alphanumeric printers to function as makeshift graphic devices',
    descriptionRu: 'Вывести ASCII-арт «Пума» (COUGAR) на АЦПУ LP11. На раннем этапе развития вычислительной техники ASCII-арт был важнейшим методом, позволявшим использовать обычные текстовые принтеры в качестве графических устройств',
  },
  {
    id: 'rafos-tetris',
    stateUrl: 'states/rafos-tetris.state.zst',
    stateReady: 'Elektronika TETRIS under RAFOS+, waiting for a level',
    title: 'RAFOS+ Tetris',
    caption: 'Tetris on 15IE-00-013',
    image: 'assets/images/games/rafos-tetris.png',
    alt: 'Elektronika TETRIS running under RAFOS+ on the 15IE-00-013 console in yaPDP',
    description: 'Elektronika TETRIS under RAFOS+ on the 15IE-00-013 console with KOI-7 N2 — pick a level 0-9 and play.',
    descriptionRu: 'Советский «Тетрис» (Электроника) под управлением RAFOS+ на дисплее 15ИЭ-00-013 с КОИ-7 N2 — выберите уровень 0–9 и играйте.',
  },
];

export const FEATURES_EN: FeatureItem[] = [
  {
    id: 'front-panel',
    title: 'Authentic Front Panel',
    description: 'Every switch, LED, and rotary knob faithfully recreated. Toggle in a bootstrap loader the way DEC engineers did in the 1970s.',
  },
  {
    id: 'teletype',
    title: 'Model 33 ASR Teletype',
    description: 'A fully animated Google60-style teletype connected as the operator console — complete with paper printing, keypunch sounds, line-feed whirs and authentic nroff/man overstrike rendering.',
  },
  {
    id: 'vt52',
    title: 'VT52 / VT100 Terminals',
    description: 'Video terminals rendered on canvas, for guest OSes that prefer them: a DECscope VT52 or a DEC VT100 (ANSI), chosen per terminal — console TT0, TTY 1 and TTY 2 — each drawn in its own cabinet.',
  },
  {
    id: 'vt11',
    title: 'VT11 Display',
    description: 'An optional DEC VT11 vector-graphics display processor on its own green-phosphor CRT page, enabled from the CONFIG page.',
  },
  {
    id: 'bootable-media',
    title: 'Bootable Media',
    description: 'Fifteen bootable disk and tape images — Unix V5, BSD 2.9 & 2.11, Ultrix-11, RSX-11M (3.2 & 4.6), RSTS/E (4B-17 through 10.1), RT-11 and XXDP diagnostics — plus the paper-tape reader for the self-building bootstrap and for programs like BASIC-11 and Lunar Lander.',
  },
  {
    id: 'instant-run',
    title: 'Instant Run & Games',
    description: 'Carousels that teleport into a guest that is already running: historical games (Lunar Lander on the VT11, Space Invaders, Dungeon, Adventure, Time52) and an LP11 ASCII-art demo. Inside the emulator the magic wand adds a Scenario tab with the same pre-built states.',
  },
  {
    id: 'machine-states',
    title: 'Shareable Machine States',
    description: 'Save, export, import and share the whole machine — memory, devices, screens, paper and disk overlays — as a .state.zst file, a text envelope or a GitHub Gist link. A self-contained state carries its disk images, so an exhibit restores anywhere.',
  },
  {
    id: 'pause',
    title: 'Host-level Pause',
    description: 'One control freezes the entire machine — CPU, devices, terminals and sound — without touching the PDP-11 HALT/WAIT state, and survives a page reload.',
  },
  {
    id: 'storage',
    title: 'Persistent Storage',
    description: 'All disk and tape images are preloaded. Changes to disk contents persist in browser storage across sessions.',
  },
  {
    id: 'paper-tape',
    title: 'Paper Tape Reader',
    description: 'Load BASIC‑11, ODT‑11, ED‑11, or Lunar Lander from simulated paper tape.',
  },
  {
    id: 'desktop-app',
    title: 'Desktop App',
    description: 'The same emulator is packaged as a native offline Tauri desktop application — see the README for the two installer variants.',
  },
];

export const FEATURES_RU: FeatureItem[] = [
  {
    id: 'front-panel',
    title: 'Аутентичная пультовая панель',
    description: 'Каждый тумблер, светодиод и поворотный переключатель воссозданы до мельчайших деталей. Загружайте начальный загрузчик тумблерами, как инженеры DEC в 1970-х.',
  },
  {
    id: 'teletype',
    title: 'Телетайп Model 33 ASR',
    description: 'Полностью анимированный телетайп в стиле Google60 в качестве консоли оператора — с печатью на рулонной бумаге, звуками клавиш и каретки, и честным оверстрайком.',
  },
  {
    id: 'vt52',
    title: 'Терминалы VT52 / VT100',
    description: 'Видеотерминалы на базе Canvas для операционных систем, предпочитающих терминалы: DECscope VT52 или DEC VT100 (ANSI) — выбираются отдельно для консоли TT0, TTY 1 и TTY 2, каждый в собственном корпусе.',
  },
  {
    id: 'vt11',
    title: 'Векторный дисплей VT11',
    description: 'Опциональный векторный графический процессор DEC VT11 с зеленым люминофором на отдельной странице, включаемый через CONFIG.',
  },
  {
    id: 'bootable-media',
    title: 'Загрузочные носители',
    description: 'Пятнадцать загрузочных образов на дисках и лентах — Unix V5, BSD 2.9 и 2.11, Ultrix-11, RSX-11M (3.2 и 4.6), RSTS/E (от 4B-17 до 10.1), RT-11 и диагностика XXDP, — а также считыватель перфоленты для самосборного загрузчика и для программ вроде BASIC-11 и Lunar Lander.',
  },
  {
    id: 'instant-run',
    title: 'Мгновенный запуск и игры',
    description: 'Карусели, которые переносят в уже работающую гостевую систему: исторические игры (Lunar Lander на дисплее VT11, Space Invaders, Dungeon, Adventure, Time52) и демонстрация ASCII-арта на принтере LP11. Внутри эмулятора у волшебной палочки есть вкладка Scenario с теми же готовыми состояниями.',
  },
  {
    id: 'machine-states',
    title: 'Обмен состояниями машины',
    description: 'Сохранение, экспорт, импорт и передача целой машины — памяти, устройств, экранов, бумаги и дисковых оверлеев — файлом .state.zst, текстовым конвертом или ссылкой на GitHub Gist. Самодостаточное состояние несёт образы дисков, поэтому экспонат восстанавливается где угодно.',
  },
  {
    id: 'pause',
    title: 'Пауза всей машины',
    description: 'Одно управление замораживает всю машину — процессор, устройства, терминалы и звук, — не меняя состояние HALT/WAIT PDP-11, и переживает перезагрузку страницы.',
  },
  {
    id: 'storage',
    title: 'Постоянное хранение',
    description: 'Все образы дисков и лент уже предзагружены. Изменения на виртуальных дисках сохраняются в локальном хранилище браузера между сессиями.',
  },
  {
    id: 'paper-tape',
    title: 'Считыватель перфоленты',
    description: 'Загружайте BASIC‑11, ODT‑11, ED‑11 или Lunar Lander напрямую с эмулированной перфоленты.',
  },
  {
    id: 'desktop-app',
    title: 'Настольное приложение',
    description: 'Эмулятор выпускается и как автономное офлайн-приложение для Windows и Linux — без браузера и без сети.',
  },
];

export const RESOURCE_LINKS: ResourceLinkItem[] = [
  {
    id: 'emulator',
    name: 'yaPDP emulator (online)',
    displayUrl: 'pdp11.html',
    url: 'pdp11.html',
    notes: 'Interactive in-browser PDP-11/70 emulator',
  },
  {
    // The manual as a printable document, in the language of the page that is
    // reading this table: an English reader gets manual.pdf, a Russian one
    // manual_ru.pdf. Both files sit next to manual.html at the site root, so
    // the link works from the landing page and from a downloaded copy alike.
    id: 'manual-pdf',
    name: 'User Manual (PDF)',
    nameRu: 'Руководство пользователя (PDF)',
    displayUrlEn: 'manual.pdf',
    displayUrlRu: 'manual_ru.pdf',
    urlEn: 'manual.pdf',
    urlRu: 'manual_ru.pdf',
    notes: 'Printable edition with a cover — same text as the manual, on paper',
    notesRu: 'Печатное издание с обложкой — тот же текст, что и в мануале, на бумаге',
  },
  {
    id: 'upstream',
    name: 'Hosted live demo (upstream)',
    displayUrl: 'https://paulnank.github.io/pdp11-js/pdp11.html',
    url: 'https://paulnank.github.io/pdp11-js/pdp11.html',
    notes: 'Upstream reference implementation by Paul Nankervis',
  },
  {
    id: 'github',
    name: 'Source code (GitHub)',
    displayUrl: 'https://github.com/amesk/yaPDP',
    url: 'https://github.com/amesk/yaPDP',
    notes: 'Main repository and documentation',
  },
  {
    id: 'telegram',
    name: 'Telegram Channel (RU)',
    displayUrl: 'https://t.me/yaPDP_news_ru',
    url: 'https://t.me/yaPDP_news_ru',
    notes: 'Official updates and news channel by Alexei Eskenazi',
    // The channel is Russian, so it is listed in the Russian locale only: an
    // English reader was being offered a link they would not follow, and the
    // header and footer point them at GitHub Discussions instead.
    lang: 'ru',
  },
  {
    id: 'readme',
    name: 'README',
    displayUrl: 'README.md',
    url: 'https://github.com/amesk/yaPDP#readme',
    notes: 'Build instructions, guest OS table, desktop app variants',
  },
  {
    id: 'pdp11js',
    name: 'Original pdp11-js',
    displayUrl: 'https://github.com/paulnank/pdp11-js/',
    url: 'https://github.com/paulnank/pdp11-js/',
    notes: 'Original JavaScript PDP-11 CPU emulator by Paul Nankervis',
  },
  {
    id: 'google60',
    name: 'Google60 (mass:werk)',
    displayUrl: 'https://www.masswerk.at/google60/',
    url: 'https://www.masswerk.at/google60/',
    notes: 'Teletype engine by Norbert Landsteiner',
  },
];

export const DOWNLOAD_VARIANTS: DownloadVariantItem[] = [
  {
    id: 'minimal',
    variant: 'Minimal',
    ships: 'rk0 (Unix V5), rk1 (RT-11), bootcode + the demo paper tapes (BASIC-11, ODT-11, ED-11, Lunar Lander)',
    notes: '≈34 MB on Windows. Boots Unix V5, RT-11 and the paper tapes out of the box; every other image is added by drag & drop at runtime.',
  },
  {
    id: 'full',
    variant: 'Full',
    ships: 'every image — RK/RL/RP/RA disks, TM tapes, all paper tapes',
    notes: '≈120 MB on Windows, but every guest system in this manual boots offline — nothing to download, no setup.',
  },
];
