#!/usr/bin/env python3
"""Правка промптов harness внутри bun-бинарника kilo (без пересборки).

Проверено на kilocode.kilo-code-7.11.3-linux-x64/bin/kilo (Bun v1.4.4).

Таблица встроенных файлов (StandaloneModuleGraph, 95 записей по 52 байта,
начало 0x1092c31c, база смещений NB=0x6806008):

    +0   name.off,  name.len        (u32, u32)
    +8   contents.off, contents.len
    +16  sourcemap.off, sourcemap.len
    +24  bytecode.off, bytecode.len
    +32  module_info.off, module_info.len
    +40  bytecode_origin.off, bytecode_origin.len
    +48  encoding, loader, module_format, side  (u8 x4)

Коды в хвосте записи это НЕ битовые флаги, а четыре байта-перечисления bun
(CompiledModuleGraphFile: Encoding / bun_ast::Loader / ModuleFormat / FileSide):
    0x01000d01 = encoding latin1, loader 13 (text), format none, side client
    0x01000d02 = encoding utf16le, loader 13 (text), format none, side client
    0x01000500 = encoding binary,  loader 5  (file),  format none, side client
    0x01000900 = encoding binary,  loader 9  (wasm),  format none, side client
    0x01000a00 = encoding binary,  loader 10 (napi),  format none, side client
    0x00010101 = encoding latin1,  loader 1  (js),    format esm,  side server
    0x00010102 = encoding utf16le, loader 1  (js),    format esm,  side server

Два механизма правки:
  1) встроенные файлы: пишем новый текст по тому же content_off и уменьшаем
     content_len (в кодировке записи: latin1/utf16le, не как попало);
  2) строковые литералы JS-исходника (UTF-16LE): литерал заменяется на короткий
     + /*---*/ той же длины, так что размер бандла не меняется.

Команды:
  kilo_prompts.py verify  <bin>
  kilo_prompts.py list    <bin> [substr]
  kilo_prompts.py show    <bin> <substr>
  kilo_prompts.py apply   <bin> <spec.json> [--dry-run] [--out out.bin]
  kilo_prompts.py set     <bin> <substr> <text-file|-> [--dry-run] [--out out.bin]

Формат spec.json:
  {"files":    {"soul-": "текст", "shell-": "..."},
   "literals": [["\"old literal\"", "new text"]]}
"""
import json
import os
import struct
import sys

NB = 0x6806008                    # база имён и содержимого встроенных файлов
REC = 52                          # размер записи таблицы
WIN = (277_900_000, 278_060_000)  # окно поиска таблицы в файле
EXPECT_FIRST = 0x1092C31C         # начало таблицы (7.11.3)
EXPECT_RECORDS = 95               # записей в таблице (7.11.3)
EXPECT_SOUL = 'You are Kilo'      # контрольная строка базового промпта

ENC = {0: 'binary', 1: 'latin1', 2: 'utf16le'}
FMT = {0: 'none', 1: 'esm', 2: 'cjs'}
SIDE = {0: 'server', 1: 'client'}
LOADER = {0: 'jsx', 1: 'js', 2: 'ts', 3: 'tsx', 4: 'css', 5: 'file', 6: 'json',
          7: 'jsonc', 8: 'toml', 9: 'wasm', 10: 'napi', 11: 'base64',
          12: 'dataurl', 13: 'text', 14: 'bunsh'}
CODEC = {'latin1': 'latin-1', 'utf16le': 'utf-16-le', 'binary': 'latin-1'}


def sniff_utf16(raw):
    head = raw[:200]
    return (len(head) >= 20 and head[1::2].count(0) > len(head) // 4
            and head[0::2].count(0) < 5)


def parse_record(data, off):
    """Запись таблицы по адресу off или None, если это не запись."""
    no, nl, co, cl = struct.unpack_from('<IIII', data, off)
    enc, loader, fmt, side = struct.unpack_from('<BBBB', data, off + 48)
    if not (10 < nl <= 512) or not (10 < no < 200_000_000):
        return None
    if not (0 <= co < 250_000_000) or not (0 < cl < 100_000_000):
        return None
    if enc not in ENC or fmt not in FMT or side not in SIDE or loader not in LOADER:
        return None
    if not data[NB + no:NB + no + 13].startswith(b'/$bunfs/root/'):
        return None
    raw = data[NB + co:NB + co + min(cl, 200)]
    if (enc == 2) != sniff_utf16(raw):      # кодировка записи должна сходиться с байтами
        return None
    return dict(rec=off, name=data[NB + no:NB + no + nl].decode(),
                coff=co, clen=cl, abs=NB + co,
                enc=ENC[enc], loader=LOADER[loader],
                fmt=FMT[fmt], side=SIDE[side])


def scan_table(data):
    """Найти непрерывную цепочку записей таблицы встроенных файлов."""
    hits = [off for off in range(WIN[0], WIN[1], 4) if parse_record(data, off)]
    if not hits:
        raise SystemExit('таблица встроенных файлов не найдена')
    runs, cur = [], [hits[0]]
    for a, b in zip(hits, hits[1:]):
        if b - a == REC:
            cur.append(b)
        else:
            runs.append(cur)
            cur = [b]
    runs.append(cur)
    best = max(runs, key=len)
    if len(best) != EXPECT_RECORDS or best[0] != EXPECT_FIRST:
        raise SystemExit(
            'неожиданная таблица: записей %d (ожидалось %d), начало 0x%x (ожидалось 0x%x).\n'
            'Бинарник другой версии — скрипт нужно перепроверить.'
            % (len(best), EXPECT_RECORDS, best[0], EXPECT_FIRST))
    return best


class Binary:
    def __init__(self, path):
        self.path = path
        self.data = bytearray(open(path, 'rb').read())
        self.recs = scan_table(self.data)
        self.rows = [parse_record(self.data, s) for s in self.recs]
        if self.rows[0]['loader'] != 'js':
            raise SystemExit('запись 0 не JS-точка входа: %r' % (self.rows[0]['name'],))
        soul = self.find('soul-')
        if not self.raw(soul).decode(CODEC[soul['enc']], 'replace').startswith(EXPECT_SOUL):
            raise SystemExit('контрольная строка %r не найдена — версия бинарника не та'
                             % EXPECT_SOUL)

    def find(self, sub):
        hits = [r for r in self.rows if sub in r['name']]
        if len(hits) != 1:
            raise SystemExit('%r: совпало %d записей: %s'
                             % (sub, len(hits), [h['name'] for h in hits]))
        return hits[0]

    def raw(self, r):
        return bytes(self.data[r['abs']:r['abs'] + r['clen']])

    def text(self, r):
        return self.raw(r).decode(CODEC[r['enc']], 'replace')

    def map_sources(self, repo, exts=('.txt', '.md', '.scm')):
        """Сопоставить текстовые ассеты исходникам репозитория по содержимому."""
        import hashlib
        idx = {}
        for base in ('packages', 'script'):
            root = os.path.join(repo, base)
            for dirpath, dirnames, filenames in os.walk(root):
                dirnames[:] = [d for d in dirnames if d not in ('node_modules', '.git', 'dist', 'out')]
                for fn in filenames:
                    if not fn.endswith(exts):
                        continue
                    p = os.path.join(dirpath, fn)
                    try:
                        data = open(p, 'rb').read()
                    except OSError:
                        continue
                    h = hashlib.sha256(data.replace(b'\r\n', b'\n')).hexdigest()
                    idx.setdefault(h, []).append(os.path.relpath(p, repo))
        out = []
        for r in self.rows:
            if r['loader'] != 'text':
                continue
            text = self.text(r)
            h = hashlib.sha256(text.replace('\r\n', '\n').encode()).hexdigest()
            out.append((r['name'].split('/')[-1], r['enc'], sorted(idx.get(h, []))))
        return out

    def set_text(self, sub, text):
        r = self.find(sub)
        if r['enc'] == 'binary':
            raise SystemExit('%s: бинарный ассет, текст не правим' % r['name'])
        new = text.encode(CODEC[r['enc']])
        if len(new) > r['clen']:
            raise SystemExit('%s: новый текст %d байт > старых %d (%s) — только укорачивание'
                             % (r['name'].split('/')[-1], len(new), r['clen'], r['enc']))
        self.data[r['abs']:r['abs'] + len(new)] = new
        self.data[r['abs'] + len(new):r['abs'] + r['clen']] = b'\x00' * (r['clen'] - len(new))
        struct.pack_into('<I', self.data, r['rec'] + 12, len(new))   # contents.len
        return '%s: %d -> %d байт (%s)' % (r['name'].split('/')[-1], r['clen'], len(new), r['enc'])

    def patch_literal(self, old, newval):
        if not old or old[0] not in '"\'`':
            raise SystemExit('литерал должен начинаться с кавычки: %r' % old[:20])
        quote = old[0]
        b = old.encode('utf-16-le')
        pad = len(old) - len(newval) - 6
        if pad < 2:
            raise SystemExit('нет места под /*...*/: %r' % old[:40])
        rep = (quote + newval + quote + '/*' + '~' * pad + '*/').encode('utf-16-le')
        assert len(rep) == len(b)
        n = self.data.count(b)
        if not n:
            raise SystemExit('литерал не найден: %r' % old[:60])
        i = self.data.find(b)
        while i >= 0:
            self.data[i:i + len(b)] = rep
            i = self.data.find(b, i + 1)
        return 'литерал %r x%d (%d -> %d симв.)' % (old[:36], n, len(old), len(newval))

    def save(self, out):
        if os.path.realpath(out) == os.path.realpath(self.path):
            tmp = out + '.new'
            with open(tmp, 'wb') as f:
                f.write(self.data)
            os.replace(tmp, out)     # работающий процесс не ловит ETXTBSY
        else:
            with open(out, 'wb') as f:
                f.write(self.data)




def main():
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    cmd, path = sys.argv[1], sys.argv[2]
    dry = '--dry-run' in sys.argv
    out = sys.argv[sys.argv.index('--out') + 1] if '--out' in sys.argv else None

    if cmd == 'verify':
        b = Binary(path)
        print('ok: %d записей, таблица @0x%x, точка входа %r, контрольная строка на месте'
              % (len(b.rows), b.recs[0], b.rows[0]['name']))
        return

    if cmd == 'list':
        b = Binary(path)
        args = [a for a in sys.argv[3:] if not a.startswith('--')]
        sub = args[0] if args else ''
        for r in b.rows:
            if sub in r['name']:
                print('%-42s %-7s %-5s %-4s %-6s %8d  rec@0x%x content@0x%x'
                      % (r['name'].split('/')[-1], r['enc'], r['loader'], r['fmt'],
                         r['side'], r['clen'], r['rec'], r['abs']))
        return

    if cmd == 'map':
        b = Binary(path)
        repo = sys.argv[3] if len(sys.argv) > 3 else '.'
        for name, enc, hits in b.map_sources(repo):
            print('%-42s %-7s %s' % (name, enc, ', '.join(hits) if hits else '-'))
        return

    if cmd == 'show':
        b = Binary(path)
        r = b.find(sys.argv[3])
        print(b.text(r))
        return

    if cmd == 'set':
        b = Binary(path)
        text = sys.stdin.read() if sys.argv[4] == '-' else open(sys.argv[4], encoding='utf-8').read()
        print(b.set_text(sys.argv[3], text), '(dry-run)' if dry else '')
        if not dry:
            b.save(out or path)
        return

    if cmd == 'apply':
        b = Binary(path)
        spec = json.load(open(sys.argv[3], encoding='utf-8'))
        for sub, text in spec.get('files', {}).items():
            print(b.set_text(sub, text))
        for old, newval in spec.get('literals', []):
            print(b.patch_literal(old, newval))
        if dry:
            print('dry-run: ничего не записано')
        else:
            b.save(out or path)
            print('записано в', out or path)
        return

    raise SystemExit('неизвестная команда %r' % cmd)


if __name__ == '__main__':
    main()
