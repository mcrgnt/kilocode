# harness-prompts

Правка промптов harness (system prompt, описания тулов, промпты сабагентов)
в CLI `kilo`. Проверено на `kilocode.kilo-code-7.11.3-linux-x64/bin/kilo`
(bun-v1.4.4 standalone, 278 112 432 байта).

## Два способа

1. **Из исходников** (правильный, если есть форк/сборка): промпты — это обычные
   `.txt` в репозитории, bun вшивает их в бандл как `import ... from "./x.txt"`.
   Правим файл, собираем бинарь:

   ```
   bun --version                     # нужен ровно bun 1.4.4+38afee6c8 (script/kilocode/bun.json)
   zig version                       # нужен zig: apt install zig (0.14.1) — им собирается bwrap
   patchelf --version                # apt install patchelf — правит ELF interpreter
   bun install                       # ~6 мин, 1822 пакета, кэш ~2.5 ГБ
   KILO_VERSION=7.11.3 KILO_RELEASE=1 \
     bun run --cwd packages/opencode build --single --target=linux-x64
   # -> packages/opencode/dist/@kilocode/cli-linux-x64/bin/kilo (278 845 616 б, `--version` = 7.11.3)
   ```

   Проверено на Ubuntu 26.04 (bun 1.4.4, zig 0.14.1, patchelf 0.18.0, 32 ядра).
   Подводные камни:

   * `--target=linux-x64` — только через `=`; форма `--target linux-x64` падает
     в `build.ts` (`Missing value for --target=<target>`).
   * без `KILO_VERSION=...` версия становится `0.0.0-<ветка>-<timestamp>`
     (`Script.version` в `packages/script`), а без `KILO_RELEASE=1` в сборку
     попадает внешний sourcemap (+83 МБ `kilo.map`, бинарь 330 МБ вместо 278).
     `KILO_BUMP`/`KILO_PRE_RELEASE` — для релизных каналов, нам не нужны.
   * `zig` обязателен: `stageBubblewrap` (`script/kilocode/bubblewrap.ts`)
     собирает `bin/bwrap` под `x86_64-linux-musl` из исходников bubblewrap
     (скачивает тарбол в `$TMPDIR/kilo-bubblewrap/<commit>`); без zig —
     `requires Zig to compile the bundled Bubblewrap helper`.
     `KILO_SKIP_BUNDLED_BWRAP=1` шаг выключает (`KILO_BWRAP_SHA256=undefined`),
     но тогда `bin/bwrap` в установке остаётся старый, а его sha256
     бинарь проверяет (`packages/kilo-sandbox/src/bubblewrap.ts`), т.е. песочница
     молча отключается. Ставить `kilo` и `bwrap` надо парой.
   * `bun` в apt Ubuntu нет: берётся npm-тарбол `@oven/bun-linux-x64@1.4.4`,
     sha512 сверяется с `script/kilocode/bun.json`
     (`bun --revision` = `38afee6c8`), бинарь кладётся в `~/.bun/bin/bun`
     (+ симлинк `/usr/local/bin/bun`, чтобы был в PATH и у неинтерактивных шеллов).
   * `build.ts` сам делает `bun install --os="*" --cpu="*"` для `@opentui/core`,
     `@parcel/watcher`, `@ff-labs/fff-bun` — сеть нужна, и это заодно перезапускает
     корневой `postinstall` (`fix-node-pty` + `script/setup-git.ts`). `--skip-install`
     эти три установки пропускает (берётся то, что уже лежит в `node_modules` под хост).
   * `bun install` блокирует 2 postinstall (`@vscode/vsce-sign`, `msgpackr-extract`) —
     на сборку CLI не влияет.

   | ассет в бинаре | исходник |
   |---|---|
   | `soul-*.txt` | `packages/opencode/src/kilocode/soul.txt` |
   | `shell-*.txt`, `read-*`, `grep-*`, `edit-*`, `write-*`, `task-*`, ... | `packages/opencode/src/tool/<tool>/...` |
   | `default-*`, `anthropic-*`, `gpt-*`, `ling-*`, ... | `packages/opencode/src/session/prompt/*.txt` |
   | `explore-*`, `scout-*`, `orchestrator-*`, `summary-*`, `title-*` | `packages/opencode/src/agent/prompt/*.txt`, `src/kilocode/agent/*.txt` |
   | `review-*.txt` | `packages/opencode/src/kilocode/review/review.txt` |
   | `kilo-config-*.md` | `packages/opencode/src/kilocode/skills/kilo-config.md` |
   | `session-digest-*`, `tool-memory-*`, `typed-consolidation-*` | `packages/kilo-memory/src/prompts/*.txt` |

   Полная таблица (по хешу содержимого, 64/64 текстовых ассета) —
   `python3 kilo_prompts.py map <bin> <repo-root>`.

   **Локальная переустановка** (расширение VS Code держит свой бинарь в
   `~/.vscode/extensions/kilocode.kilo-code-<ver>-linux-x64/bin/`):

   ```
   E=~/.vscode/extensions/kilocode.kilo-code-7.11.3-linux-x64/bin
   D=packages/opencode/dist/@kilocode/cli-linux-x64/bin
   cp -a $E/kilo $E/bwrap ... /tmp/backup/          # бэкап старого
   cp -p $D/kilo $E/kilo.new && mv -f $E/kilo.new $E/kilo   # rename, не запись под ETXTBSY
   cp -p $D/bwrap $E/bwrap.new && mv -f $E/bwrap.new $E/bwrap
   cp -a $D/console $E/ 2>/dev/null; cp -a $D/licenses/. $E/licenses/
   ```

   Пара «kilo + bwrap» должна быть из одной сборки: бинарь вшивает sha256 своего
   `bwrap` (`KILO_BWRAP_SHA256`, в бандле — UTF-16LE) и сверяет его в
   `packages/kilo-sandbox/src/bubblewrap.ts`. `ffmpeg`, `tree-sitter/*.wasm`,
   `kilo-sandbox-*`/`kilo-sandbox-seccomp` в 7.11.3 побайтово совпали со свежей
   сборкой. Запущенные `kilo serve --port 0` (их спавнит extension host) держат
   старый inode — после замены нужно перезагрузить окно VS Code.

2. **Патч готового бинаря** (когда пересобрать нечем): `kilo_prompts.py`
   меняет текст на месте — пишет новый по тому же `contents_off` и уменьшает
   `contents_len`, ничего не сдвигая (ELF/секции не трогаются).

## Таблица встроенных файлов

bun-овский `StandaloneModuleGraph`, элемент `CompiledModuleGraphFile`
(`bun-v1.4.4/src/standalone_graph/StandaloneModuleGraph.rs`).
В 7.11.3: **95 записей по 52 байта** от `0x1092c31c`, `rec = 0x1092c31c + 52*i`,
база смещений `BASE = 0x6806008` (и для имён, и для содержимого).

```
struct Rec {                  // little-endian, 52 байта
  u32 name_off, name_len;              // +0
  u32 contents_off, contents_len;      // +8   <-- contents_len правим (rec+12)
  u32 sourcemap_off, sourcemap_len;    // +16  всегда 0
  u32 bytecode_off, bytecode_len;      // +24  0
  u32 module_info_off, module_info_len;// +32  0
  u32 bytecode_origin_off, ..._len;    // +40  0
  u8 encoding; u8 loader; u8 module_format; u8 side;   // +48
}
```

`rec[0]` — точка входа `/$bunfs/root/kilo` (78 279 878 б). Поэтому «записи
перед таблицей» — это тоже часть таблицы.

Хвостовые 4 байта — не битовые флаги, а перечисления, прочитанные как u32 LE:

| код | encoding | loader | module_format | side |
|---|---|---|---|---|
| `0x01000d01` | 1 latin1 | 13 `text` | 0 none | 1 client |
| `0x01000d02` | 2 utf16le | 13 `text` | 0 none | 1 client |
| `0x01000500` | 0 binary | 5 `file` | none | client |
| `0x01000900` | 0 binary | 9 `wasm` | none | client |
| `0x01000a00` | 0 binary | 10 `napi` | none | client |
| `0x00010101` | 1 latin1 | 1 `js` | 1 `esm` | 0 server |
| `0x00010102` | 2 utf16le | 1 `js` | 1 `esm` | 0 server |

Состав 95 записей: 5 `js` (точка входа + 4 воркера), 21 `file`, 4 `wasm`,
1 `napi`, 64 `text` (41 latin1 + 23 utf16le). Кодировка берётся из поля
`encoding`, а не угадывается: 23 текста (в т.ч. `review-*`,
`kilo-config-*.md`, `gpt-*`, `ling-*`, `ask-*`) лежат в UTF-16LE, писать в них
надо тоже UTF-16LE; в latin1-файлах не-ASCII даёт mojibake, поэтому только ASCII.

Настоящие битфлаги графа лежат отдельно, в `Offsets`-структуре перед трейлером
`\n---- Bun! ----\n` (`0x1092d838`): `byte_count=0xa127810`,
`modules_ptr={0xa126314, 0x134c}` (`0x134c = 95*52`), `entry_point_id=0`,
`flags=0x173` (`DISABLE_DEFAULT_ENV_FILES|DISABLE_AUTOLOAD_BUNFIG|
SOURCE_TEXT_CONTIGUOUS|HAS_SOURCE_HASHES|HAS_BUILTIN_BYTECODE|bit8`).

## Команды

```
kilo_prompts.py verify <bin>                          # самопроверка версии/таблицы
kilo_prompts.py list   <bin> [substr]                 # enc/loader/fmt/side + размеры
kilo_prompts.py map    <bin> [repo-root]              # ассет -> исходник по хешу
kilo_prompts.py show   <bin> <substr>
kilo_prompts.py set    <bin> <substr> <file|->        [--dry-run] [--out out.bin]
kilo_prompts.py apply  <bin> spec.json                [--dry-run] [--out out.bin]
```

`spec.json`: `{"files": {"soul-": "текст", ...}, "literals": [["\"старый литерал\"", "новый"]]}`.
Литералы — строки JS-исходника бандла (UTF-16LE), заменяются на короткий текст
+ `/*~~~~*/` той же длины, размер бандла не меняется. Запись «на месте» идёт
через `*.new` + `os.replace`, так что запущенный процесс не падает с ETXTBSY.

Самопроверка: 95 записей, начало `0x1092c31c`, запись 0 — js, в `soul-`
начинается `You are Kilo`; иначе скрипт отказывается работать (другая версия).
