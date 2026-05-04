# claude-statusline

Statusline skript pre [Claude Code](https://claude.com/claude-code) — single source of truth pre `statusLine` command. Skript je platform-independent (Windows / macOS / Linux), používa `os.homedir()` a `path.join()`, nemá žiadne hardcoded cesty.

## Súbor

- `statusline.js` — Node.js skript volaný Claude Code-om cez `statusLine.command` v `settings.json`.

## Raw URL

```
https://raw.githubusercontent.com/All4Net/claude-statusline/main/statusline.js
```

---

## Možnosti nasadenia

Nižšie sú tri varianty — podľa toho, či ide o developerský stroj (kde sa skript edituje) alebo konzumenta (kde sa len používa).

### A. Developerský stroj — git clone, edituj priamo v repe

Pre toho, kto skript reálne upravuje. Po `git push` z tohto stroja sa zmena šíri ku konzumentom.

```bash
# clone (linux/macOS)
git clone https://github.com/All4Net/claude-statusline.git ~/.claude/statusline-repo
```
```powershell
# clone (Windows PowerShell)
git clone https://github.com/All4Net/claude-statusline.git $HOME\.claude\statusline-repo
```

V `~/.claude/settings.json`:
```json
{
  "statusLine": {
    "type": "command",
    "command": "node ~/.claude/statusline-repo/statusline.js"
  }
}
```

Workflow: edituj `statusline.js` v klonovanom repe → `git commit && git push` → zmena je publikovaná pre všetkých konzumentov.

### B. Konzument — `curl` pri `SessionStart` (jednoduchý)

Pre stroje/workspaces, kde sa skript len konzumuje (napr. ephemeral Coder workspace, CI runner, kolegov stroj). Pri každom spustení `claude` sa stiahne najnovšia verzia z `main`.

V `~/.claude/settings.json`:
```json
{
  "statusLine": {
    "type": "command",
    "command": "node ~/.claude/statusline.js"
  },
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "curl -sSL --max-time 5 -o ~/.claude/statusline.js https://raw.githubusercontent.com/All4Net/claude-statusline/main/statusline.js || true"
          }
        ]
      }
    ]
  }
}
```

Pozn.:
- Po `git push` je zmena dostupná do **~5 min** (CDN cache `raw.githubusercontent.com`).
- `--max-time 5` + `|| true` znamená: pri výpadku siete session nepadne, statusline pobeží z poslednej úspešne stiahnutej verzie.
- Pre Windows konzumenta nahradiť `~/.claude/statusline.js` cestou typu `C:/Users/<user>/.claude/statusline.js` a `curl` prispôsobiť (napr. `curl.exe` cez PowerShell alebo Git Bash).

### C. Konzument — `git clone` + `git pull` pri `SessionStart` (robustnejší)

Alternatíva k variantu B pre prípady, kde chcete lokálnu git históriu / okamžitú propagáciu (bez 5-min CDN cache).

```bash
git clone https://github.com/All4Net/claude-statusline.git ~/.claude/statusline-repo
```

V `~/.claude/settings.json`:
```json
{
  "statusLine": {
    "type": "command",
    "command": "node ~/.claude/statusline-repo/statusline.js"
  },
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "git -C ~/.claude/statusline-repo pull --quiet --ff-only || true"
          }
        ]
      }
    ]
  }
}
```

### Špecificky pre Coder workspace

Použiť variant B alebo C. Pre automatický clone pri vytvorení workspace môže workspace template / dotfiles repo obsahovať skript, ktorý urobí `git clone` (variant C) alebo iniciálny `curl` (variant B). `SessionStart` hook potom udržiava súbor čerstvý počas života workspace.

## Workflow

- Zmena: pull request alebo direct push na `main` z developerského stroja (variant A).
- Propagácia ku konzumentom: automaticky pri ďalšom spustení `claude` cez `SessionStart` hook (variant B/C).
