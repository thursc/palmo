[English](./README.md) | Português (Brasil)

# Palmo

[![CI](https://github.com/thursc/palmo/actions/workflows/ci.yml/badge.svg)](https://github.com/thursc/palmo/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@thursc/palmo)](https://www.npmjs.com/package/@thursc/palmo)
[![Licença: MIT](https://img.shields.io/badge/License-MIT-4B5563)](./LICENSE)
[![Node.js >=24](https://img.shields.io/badge/Node.js-%3E%3D24-339933)](./package.json)

**Controle de Android rápido, seguro e reversível para agentes de IA e terminal — via USB ou Wi-Fi, sem root e sem app no celular.**

CLI local, servidor MCP `stdio` (10 ferramentas) e skill portável para diagnosticar, otimizar, limpar e operar celulares e tablets Android. Licença MIT, agnóstico de modelo e agnóstico de harness.

---

## Por que não usar apenas `adb` puro?

Dar `adb shell` livre para um agente de IA funciona para comandos pontuais de desenvolvimento (`adb logcat`), mas traz riscos e gargalos reais em aparelhos do dia a dia:

1. **Limites de segurança fora do prompt.** Com `adb shell` solto, um agente confuso ou enganado por texto na tela pode ler códigos 2FA nas notificações, tirar print de apps bancários, rodar `rm -rf /sdcard/DCIM`, abrir links `tel:` ou desativar pacotes críticos de fabricante causando bootloop. O Palmo aplica guarda `strict` *fail-closed* (travável no host via `PALMO_FORCE_STRICT=1`), listas anti-bootloop por OEM, URLs restritas a `http(s)` e quarentena reversível em `/sdcard/.palmo-trash/`, sem `rm -rf`.
2. **Menor latência e menos tokens na automação de tela.** Um `uiautomator dump` cru devolve `100–250 KB` de XML que estoura o limite de resposta do MCP e obriga scripts extras de parsing, enquanto `adb shell input` leva `~400–800 ms` por ação e quebra acentos. O Palmo devolve árvores compactas `< 4 KB` (`e1..eN`) direto na resposta, reaproveita cache verificado pelo guarda entre ações consecutivas, executa lotes multi-passo e injeta toques/texto Unicode no canal aquecido do `scrcpy`, normalmente em `< 50 ms` (a atualização periódica da geometria da tela soma uma ida e volta ao ADB).
3. **Alterações reversíveis e verificação pós-reboot.** Comandos shell avulsos não deixam rastro para desfazer. O Palmo simula antes com `--dry-run`, grava histórico pré-mutação antes de alterar, reverte na ordem inversa exata com `palmo undo <historyId>` e verifica aderência após reiniciar com `palmo verify`.
4. **Pegadinhas reais de Android 11–17 e OEMs resolvidas uma única vez.** Escopo `--user 0` (evitando `SecurityException` de Pasta Segura / perfil de trabalho), parser de foco do Android 16/17, contorno do `du` do Toybox sob `Permission denied` e análise híbrida de armazenamento via `MediaStore` + `dumpsys diskstats` que termina em segundos em vez de dar timeout no FUSE em aparelhos de 256–512 GB.

| Tarefa | `adb` puro | `palmo` |
| :--- | :--- | :--- |
| **Ler a tela (UI)** | `100–250 KB` de XML cru + scripts de parsing | **`< 4 KB`** compacto (`e1..eN`) inline + cache verificado |
| **Toques, texto e lotes** | `~400–800 ms`/ação via `adb input`, limitado a ASCII | Normalmente **`< 50 ms`** no canal `scrcpy` aquecido, Unicode completo e lotes multi-passo |
| **Privacidade e segurança** | Nenhuma — depende de o modelo não errar | **Guarda `strict` *fail-closed***, `PALMO_FORCE_STRICT=1`, zero `rm -rf` |
| **Debloat e perfis YAML** | Chute manual de pacotes, sem rollback | **UAD-ng + listas anti-bootloop por OEM**, `--dry-run`, `undo` e `verify` |
| **Análise de espaço (aparelhos grandes)** | `du`/`find` no FUSE pode estourar timeout (`> 60 s`) em `Android/` | **`~3–10 s`** híbrido `MediaStore` + `diskstats` + `du` (`< 8 KB` inline) |
| **Conexão e multi-dispositivo** | Controle manual de seriais | **ADB USB e Wi-Fi** com trava contra aparelho ambíguo |

---

## O que é obrigatório vs. opcional

| Componente | Obrigatório? | Para que serve | Como obter |
| :--- | :--- | :--- | :--- |
| **Node.js `>= 24` LTS** | **Obrigatório** | Executa a CLI `palmo` e o servidor MCP | [nodejs.org](https://nodejs.org/) ou gerenciador de pacotes |
| **`adb` (Android Platform Tools)** | **Obrigatório** | Ponte ADB local oficial (`127.0.0.1:5037`) via USB ou Wi-Fi | `winget` / `brew` / `apt` (Passo 1 abaixo) |
| **`scrcpy-server` v3.3.4** *(89 KB)* | Opcional *(recomendado)* | Ativa entrada de UI ~10× mais rápida (entrada normalmente em `< 50 ms` no canal binário aquecido do `scrcpy`, sem contar as atualizações periódicas da tela e as checagens do guarda; depende de `palmo scrcpy sync` ou `PALMO_SCRCPY_SERVER_PATH`); binário oficial Apache-2.0 verificado por SHA-256 pinado e auto-detectado | `palmo scrcpy sync` |
| **Catálogo UAD-ng** | Opcional *(obrigatório para `debloat`)* | Lista comunitária curada exigida por `palmo debloat` para limpeza segura de pacotes de sistema (salva fora do Git) | `palmo uad sync` |
| **`ffmpeg`** | Opcional | Decodificação mais rápida de screenshots via `scrcpy`; em `--driver auto`, screenshots fazem fallback automático para o `screencap` padrão do Android quando ausente (`--driver scrcpy` exige `scrcpy-server` + `ffmpeg`) | Instalar no `PATH` ou definir `PALMO_FFMPEG_PATH` |
| **`palmo-ui-daemon.dex`** *(~24 KB)* | Opcional | Helper residente via `app_process` + `UiAutomation` (sem APK e sem root) para snapshots rápidos e `wait_settle` orientado a eventos mesmo em telas animadas onde `uiautomator dump` dá timeout; auto-detectado em `PALMO_DATA_DIR/bin/` com fallback transparente para `uiautomator dump` | Compilar com `android-helper/build-dex.ps1` (Windows) ou `android-helper/build-dex.sh` (Linux/macOS); veja [`android-helper/README.md`](./android-helper/README.md) |

Diagnóstico, gerenciamento de apps, perfis de configurações e controle de tela via ADB padrão funcionam apenas com **Node.js 24+** e **`adb`** (`palmo debloat` requer o catálogo sincronizado via `palmo uad sync`, e o canal de baixa latência do `scrcpy` depende de `palmo scrcpy sync` ou `PALMO_SCRCPY_SERVER_PATH`). Nenhum binário de terceiros nem catálogo GPLv3 é incluído no repositório.

---

## Início Rápido

### 1. Instale Node.js 24+ e `adb`

- **Windows (PowerShell):**
  ```powershell
  winget install OpenJS.NodeJS.LTS
  winget install Google.PlatformTools
  ```
- **macOS (Homebrew):**
  ```bash
  brew install node@24 android-platform-tools
  ```
  *(Garanta que o `bin` do `node@24` do Homebrew esteja no `PATH` e confira com `node --version`.)*
- **Linux (Debian / Ubuntu):**
  ```bash
  sudo apt update && sudo apt install -y adb
  # Instale Node.js >= 24 LTS via NodeSource, nvm ou pacote da sua distribuição
  ```

### 2. Ative a Depuração USB ou por Wi-Fi no Android

1. Abra **Configurações → Sobre o telefone → Informações do software** (ou **Sobre o dispositivo**) e toque **7 vezes** em **Número de compilação** (em Xiaomi/POCO/Redmi, toque em **Versão do OS / HyperOS / MIUI**).
2. Abra **Configurações → Opções do desenvolvedor** e ative **Depuração USB** (ou **Depuração por Wi-Fi** no Android 11+).
3. **USB:** conecte o cabo com a tela desbloqueada, selecione **Transferência de arquivos** se solicitado e confirme **"Sempre permitir deste computador"**.
4. **Wi-Fi (Android 11+, opcional):** abra **Opções do desenvolvedor → Depuração por Wi-Fi**, toque em **Parear dispositivo com código de pareamento**, rode `adb pair <ip>:<porta-pareamento> <código>` e depois `adb connect <ip>:<porta-conexão>` se não conectar automaticamente via mDNS.
5. **Notas por fabricante:**
   - **Samsung (One UI 6+):** desative **Configurações → Segurança e privacidade → Bloqueador automático** se estiver ligado, ou comandos e instalações via USB serão bloqueados.
   - **Xiaomi / POCO / Redmi:** ative também **Depuração USB (Configurações de segurança)** para permitir injeção de toques e texto.
   - **OnePlus / OPPO / Realme (OxygenOS / ColorOS):** ative **Desativar monitoramento de permissões** (*Disable permission monitoring*) em **Opções do desenvolvedor** para que instalações e comandos de UI/configurações via ADB funcionem.

### 3. Instale e teste

**Via npm (mais rápido):**
```bash
npm install -g @thursc/palmo
palmo devices
```
*(Ou rode sem instalar globalmente: `npx -y @thursc/palmo devices`.)*

**Ou pelo código-fonte:**
```bash
git clone https://github.com/thursc/palmo.git
cd palmo
npm ci
npm run build
npm link

palmo devices
```

### 4. Extras opcionais (1 comando cada)

```bash
# Entrada de UI rápida (normalmente < 50 ms no canal aquecido do scrcpy) com scrcpy-server v3.3.4 oficial (SHA-256 verificado e auto-detectado):
palmo scrcpy sync

# Obrigatório para palmo debloat: catálogo comunitário UAD-ng para debloat seguro de sistema (simulação por padrão):
palmo uad sync
```

---

## Referência da CLI

Passe `--json` nos comandos da CLI para saída estruturada (não aplicável a `palmo mcp`, que fala JSON-RPC MCP em `stdio`) e `-d <serial>` (ou `--device <serial>`) nos comandos que atuam em um dispositivo quando houver mais de um aparelho Android conectado (não aplicável a `palmo mcp`, `palmo uad sync` ou `palmo scrcpy sync`). Com `--json`, resultados de sucesso são escritos em `stdout` e erros estruturados (`{ "error": { "code", "message", "retryable" } }`) são escritos em `stderr`.

### Diagnóstico (somente leitura)
```bash
palmo devices                       # Lista aparelhos conectados (serial, modelo, OEM, versão Android)
palmo info                          # Resumo do aparelho (modelo, OEM, versão Android, bateria, tela, armazenamento)
palmo diag                          # Diagnóstico estruturado (bateria, wakelocks, RAM, /data)
```

### Aplicativos e URLs
```bash
palmo apps                          # Lista apps do usuário primário (--user, --system, --disabled, --query <texto>)
palmo apps --user --query maps      # Filtra pacotes instalados por substring (case-insensitive)
palmo install ./app.apk             # Instala um APK local no aparelho
palmo launch com.example.app        # Abre um aplicativo pelo nome do pacote
palmo launch --query maps --then-snapshot  # Abre por nome + snapshot estabilizado (--settle-timeout-ms <ms>)
# Opções de --then-snapshot: --mode strict|open --lock-ui --allow-ui --format compact|full --max-nodes <n>
palmo stop com.example.app          # Fecha (force-stop) um aplicativo pelo nome do pacote
palmo open-url https://example.com  # Abre uma URL http:// ou https://
```

### Debloat seguro e `undo`
```bash
palmo uad sync                      # Baixa/atualiza o catálogo UAD-ng no cache local
palmo debloat                       # Simulação (--dry-run padrão) em pacotes de sistema (-s --user 0)
palmo debloat --apply               # Aplica desativações seguras e retorna um <historyId> reversível
palmo undo <historyId>              # Desfaz alterações registradas na ordem inversa exata
```

Flags opcionais de `debloat`: `--include-advanced`, `--action disable|suspend|uninstall` (`suspend` é uma alternativa segura e reversível em OEMs modernos como HyperOS/Android 16–17 onde `disable-user` é bloqueado; `uninstall` exige APKs confirmados em partição de sistema) e `--pkg <pacote>` (repetível).

### Perfis YAML declarativos
Exemplos prontos em [`profiles/examples/`](./profiles/examples/) (`personal-safe.yaml`, `kiosk-display.yaml`, `automation-device.yaml`). Guarde perfis pessoais em `profiles/local/` (ignorado pelo Git).

```bash
palmo apply profiles/examples/personal-safe.yaml --dry-run   # Mostra o diff sem alterar o aparelho
palmo apply profiles/examples/personal-safe.yaml             # Aplica de forma idempotente e gera <historyId>
palmo verify profiles/examples/personal-safe.yaml            # Confere aderência ao perfil (exit 0/1)
palmo undo <historyId>                                       # Reverte pacotes, settings, appops, standby buckets e batteryWhitelist (Doze)
```

> **Nota:** Aplicar um perfil altera apenas o estado do aparelho (`packages`, `settings`, `appops`, `standbyBuckets`, `batteryWhitelist` (Doze)). Os campos `guardMode` e `lockUiByDefault` são metadados declarativos e **não** ficam persistidos para chamadas futuras — informe `--mode` (`guardMode`) e `--lock-ui` (`lockUiByDefault`) explicitamente em cada chamada CLI ou MCP de UI.
>
> **Dica antes de reiniciar:** Após desativar, suspender ou desinstalar pacotes com `palmo apply` ou `palmo debloat --apply`, aguarde ~15 segundos antes de rodar `adb reboot` (ou reinicie pelo menu do próprio aparelho) para o `PackageManagerService` do Android gravar as alterações de pacotes em disco.

### Análise de Armazenamento e Quarentena Reversível (Sandbox `/sdcard`)
Inspecione metadados do armazenamento compartilhado do usuário (sem ler conteúdo de arquivos) e organize ou coloque itens em quarentena reversível, sem `rm -rf`:

```bash
palmo storage analyze --path /sdcard --limit 20 --min-size-mb 10   # Análise híbrida rápida (MediaStore + diskstats + pastas, APKs e lixeira)
palmo storage analyze --include-android                            # Inclui /sdcard/Android/data e /sdcard/Android/obb (mais lento no FUSE)
palmo storage list --path /sdcard/Download --limit 50              # Entradas diretas (apenas metadados)
palmo storage trash /sdcard/Download/old.apk                       # Simulação (--dry-run padrão)
palmo storage trash /sdcard/Download/old.apk --apply               # Move para /sdcard/.palmo-trash/<historyId>/
palmo storage move /sdcard/Download/doc.pdf /sdcard/Documents/doc.pdf --apply  # Move/renomeia de forma reversível
palmo undo <historyId>                                             # Restaura arquivos movidos ou em quarentena na ordem inversa
```

- **Análise rápida amigável a FUSE:** `storage analyze` em `/sdcard` ignora por padrão as árvores FUSE lentas `/sdcard/Android/data` e `/sdcard/Android/obb` (informando-as em `excludedPaths`; use `--include-android` / `includeAndroid: true` para incluir), sumariza `/sdcard/Android/media` e `largestFiles` via índice somente-leitura do `MediaStore` com fallback automático para `find`, e adiciona totais agregados best-effort do `dumpsys diskstats` (`storageSummary`).
- **Sandbox de caminho:** restrito estritamente a `/sdcard` (e `/storage/emulated/0`, canonizado para `/sdcard`); rejeita traversal (`..`/`.`), symlinks, sobrescritas, a raiz `/sdcard` e mutações dentro de `/sdcard/.palmo-trash`.
- **Proteção `strict` (`--mode strict|open`):** o modo `strict` (padrão) bloqueia `trash` e `move` em `/sdcard/DCIM` (incluindo `DCIM/Camera`), `/sdcard/Android/data`, `/sdcard/Android/obb`, `Databases`/`Backups` do WhatsApp e qualquer ancestral que os contenha (respeitando `PALMO_FORCE_STRICT=1`).

### Controle de tela (modo `strict` por padrão)
```bash
palmo scrcpy sync                                            # Opcional: baixa e verifica scrcpy-server v3.3.4 (--force para refazer)
palmo snap                                                   # Árvore compacta de elementos clicáveis (e1..eN) + stateHash (--compact com --json)
palmo act --actions '[{"type":"tap","ref":"e1"}]' \
  --expected-hash <stateHash> --then-snapshot                # Executa um lote (tap/type/swipe/key/wait, scrollToText, tapAndWaitChange, ...)
palmo act --actions-file actions.json --then-snapshot        # Lote shell-safe via arquivo JSON UTF-8 (máx. 64 KiB; PowerShell/Linux/macOS)
palmo act --actions - --json < actions.json                  # Ou via stdin (máx. 64 KiB; no PowerShell: Get-Content -Raw actions.json | palmo act --actions -)
palmo act --actions-file actions.json --then-snapshot --settle-timeout-ms 0  # Desliga a estabilização automática
palmo screenshot --out screen.png                            # Screenshot PNG redimensionado sob demanda
```

- **Opções de snapshot:** `snap` e `act` também aceitam `--since-state-hash`, `--delta`, `--format <compact|full|delta>` e `--max-nodes` (no `act`, as de delta/formato exigem `--then-snapshot`). O cache de delta fica em memória por processo, então uma nova chamada da CLI pode devolver a árvore compacta com `deltaFallback: "cache_miss"`. `--max-dimension` é exclusivo de `palmo screenshot`.

- **Driver (`--driver auto|adb|scrcpy`):** o padrão `auto` usa `scrcpy` automaticamente quando disponível (`palmo scrcpy sync` e, para screenshots, também `ffmpeg`) e faz fallback para o ADB padrão (`input` / `screencap`) quando ausente. Usar `--driver scrcpy` explicitamente desativa o fallback e exige `scrcpy-server` (e `ffmpeg` em `screenshot`).
- **Ações semânticas de UI e abertura rápida (MCP):** `ui_act` suporta `tapText`, `typeInto` (com confirmação de foco pós-toque mesmo quando o teclado desloca o campo; sem `ref`/`textMatch`, digita no único campo editável em foco, então `tapText` → `waitSettle` → `typeInto` cabe em 1 turno), `scrollToText` (busca além da área visível), `tapAndWaitChange` (toca e confere se a tela mudou), `waitForText` e `waitSettle` (lotes multi-tela dentro do mesmo app em 1 único turno), além de `tap`/`type`/`swipe`/`key`/`wait`. `app_manage` (`action: "launch"`) aceita `query` por nome (ex.: `"maps"`, cache de 5 min, *fail-closed* em ambiguidade) com `thenSnapshot: true` para abrir, pré-aquecer `UiDaemon` + `scrcpy` em paralelo, estabilizar e devolver `device` + snapshot numa única chamada.
- **Formato de snapshot, deltas e estabilização:** na CLI, `palmo snap --json` mantém o schema completo `UiElement[]` por padrão (use `--compact` para linhas concisas por elemento). No MCP, `ui_snapshot` (`mode: "snapshot"`) e `ui_act` (`thenSnapshot: true`) aceitam `format: "compact" | "full"` (padrão `"compact"`, `< 4 KB` em telas típicas), diffs opcionais via `sinceStateHash` + `delta: true` para economizar tokens e `settleTimeoutMs` (`0..10000 ms`) com espera orientada a eventos (`UiDaemon` v3 `wait_settle`) ou adaptativa. A estabilização automática vem ligada com `thenSnapshot: true` (até 5 s na abertura; 2,5 s no `ui_act` após navegação, toques ou envio); passe `settleTimeoutMs: 0` para desativar. O guarda `strict` coalesce as leituras `dumpsys` em 1 único comando shell com nonce criptográfico preservando todas as travas *fail-closed*; quando `palmo-ui-daemon.dex` está em `PALMO_DATA_DIR/bin/`, os snapshots usam o daemon `app_process` residente automaticamente com fallback transparente para `uiautomator dump`.
- **Modo de guarda (`--mode strict|open`):** o padrão é `strict` e é informado por chamada CLI ou MCP (nunca persistido por `palmo apply`). Use `--mode open` apenas em aparelhos dedicados sem contas pessoais. Use `--lock-ui` (`lockUiByDefault`) / `--allow-ui` (`allowUi`) por chamada para restringir o acesso de tela em modo `strict`.

---

## Servidor MCP (`palmo mcp`) e Skill Portável

`palmo mcp` inicia um servidor MCP **`stdio`-only** (sem porta HTTP aberta) expondo **10 ferramentas**:

`device_list`, `device_info`, `device_diag`, `app_manage`, `debloat`, `profile_apply`, `storage_manage`, `undo`, `ui_snapshot`, `ui_act`.

Execute `palmo doctor [--json]` para verificar Node, ADB, autorização dos dispositivos, scrcpy e SHA-256 do daemon. O código de saída é 1 para `blocked` e 0 para `ready` ou `degraded`. Consulte `nextSteps` para corrigir pendências.

Use `palmo mcp --print-config <cliente>` para visualizar sem gravar ou `palmo mcp --install <cliente> [--config-path <caminho>]` para registrar `npx -y @thursc/palmo mcp`. Ambos aceitam `--json`. Escolha `antigravity`, `claude` (Claude Code), `cursor` (JSON) ou `codex` (TOML). A instalação salva uma cópia `.bak.<timestamp>` antes de substituir um arquivo alterado. Em caso de TOML ambíguo, incorpore a prévia manualmente. Sem opções, `palmo mcp` inicia o servidor via stdio.

CLI e MCP compartilham limites e validação. Use `palmo snap --delta --since-state-hash <hash>` ou `ui_snapshot` com `delta: true` e `sinceStateHash`. O hash isolado é inválido. O delta exige formato compacto. Em ações, formato e delta exigem `--then-snapshot` ou `thenSnapshot: true`. Sem uma base explícita, o delta de ações usa o hash esperado ou a última árvore em cache.

O UiDaemon antecipa a leitura de nós na API 33+, recorta os limites visíveis, seleciona janelas relevantes e expõe `errorText`, `paneTitle` e `heading` quando disponíveis. A recuperação de uma `ref` exige uma única correspondência compatível. Se `details.reason` indicar `target_disappeared`, `target_shifted` ou `target_occupied`, capture uma nova árvore e reavalie o alvo antes de agir.

### Clientes MCP em JSON (`mcpServers`)

```json
{
  "mcpServers": {
    "palmo": {
      "command": "npx",
      "args": ["-y", "@thursc/palmo", "mcp"]
    }
  }
}
```

*(Se instalado globalmente com `npm install -g @thursc/palmo` ou `npm link`, use `"command": "palmo"` e `"args": ["mcp"]`; pelo código-fonte sem link, aponte `"command": "node"` para `"/caminho/para/palmo/dist/cli/index.js"`.)*

### Clientes MCP em YAML (`mcp_servers`)

```yaml
mcp_servers:
  palmo:
    command: "npx"
    args: ["-y", "@thursc/palmo", "mcp"]
```

### Skill Portável

Copie [`skills/palmo/SKILL.md`](./skills/palmo/SKILL.md) para a pasta de skills do seu harness de agentes para aplicar o fluxo em 3 níveis (ADB direto primeiro → árvore de UI `e1..eN` → screenshot sob demanda) e as regras padrão de segurança em qualquer modelo.

---

## Múltiplos Dispositivos e Agentes Paralelos

O Palmo funciona de fábrica com vários aparelhos Android conectados ao mesmo tempo via ADB USB e Wi-Fi, inclusive com sessões paralelas de CLI ou agentes MCP:

- **Fixe o serial alvo:** rode `device_list` (ou `palmo devices`) uma vez e passe `device: "<serial>"` / `--device <serial>` em todas as chamadas seguintes — mesmo com apenas 1 aparelho conectado — para evitar `AMBIGUOUS_DEVICE` caso outro dispositivo seja conectado durante a sessão.
- **Padrão por sessão (`PALMO_DEVICE`):** defina `PALMO_DEVICE=<serial>` em um terminal ou processo MCP; `device` / `--device` explícito sempre tem precedência, enquanto `device_list` / `palmo devices` continua listando todos os aparelhos conectados.
- **Isolamento em paralelo e limite de concorrência:** dentro de um mesmo processo CLI/MCP, a `SerialQueue` serializa mutações por serial sem bloquear outros dispositivos; sessões `scrcpy`, cache de snapshots de UI e escritas atômicas via `.tmp` (`history/`, `cache/`, `bin/`) permanecem isolados entre aparelhos e processos. Como a `SerialQueue` é em memória por processo (sem lock entre processos), use apenas um agente/sessão de mutação por serial.
- **Daemon ADB compartilhado:** todos os aparelhos USB e Wi-Fi compartilham `127.0.0.1:5037` — nunca rode `adb kill-server` enquanto outras sessões puderem estar ativas.

---

## Resumo de Segurança e Privacidade

- **Guarda `strict` (*fail-closed*):** bloqueia `snap`, `screenshot` e `act` ao detectar app sensível ([`policies/sensitive-apps.yaml`](./policies/sensitive-apps.yaml)), janela `FLAG_SECURE`, tela de bloqueio (`KEYGUARD_ACTIVE`), gaveta de notificações aberta (`NOTIFICATION_SHADE_ACTIVE`) ou saída malformada do sistema. Também bloqueia `KEYCODE_NOTIFICATION` em `strict`, nunca lê notificações nem área de transferência e suporta `PALMO_FORCE_STRICT=1` para recusar o modo `open` no host.
- **Proteção contra desvio de tela (`STALE_UI_STATE`):** valida `expectedStateHash` antes do lote, monitora o contexto de janela/atividade entre passos e interrompe no primeiro desvio real ou alvo incompatível.
- **Anti-bootloop e reversibilidade:** bloqueia pacotes críticos de OEM/AOSP ([`policies/oem-protected.yaml`](./policies/oem-protected.yaml)) e pacotes `Unsafe` do UAD-ng, limita o debloat automático a pacotes de sistema (`-s --user 0`) e grava histórico reversível em `PALMO_DATA_DIR/history/`.
- **Quarentena de armazenamento em sandbox:** restringe os comandos `storage` a `/sdcard`, nunca usa `rm -rf`, recusa symlinks e sobrescritas, protege `DCIM`, `Android/data`, `Android/obb` e backups/bancos do WhatsApp em modo `strict` (com suporte a `PALMO_FORCE_STRICT=1`) e registra histórico reversível.
- **Validação estrita de entrada:** escape POSIX seguro nos argumentos ADB, `open-url` restrito a `http://`/`https://` e verificação de SHA-256 pinado no download do `scrcpy-server`.

Veja [`SECURITY.md`](./SECURITY.md) para o modelo de ameaças completo e o canal de reporte de vulnerabilidades.

---

## Variáveis de Ambiente (todas opcionais)

| Variável | Padrão | Uso |
| :--- | :--- | :--- |
| `PALMO_DATA_DIR` | `%LOCALAPPDATA%\palmo` (Windows) · `~/.local/share/palmo` (Linux/macOS) | Cache local (`uad_lists.json`, `scrcpy-server-v3.3.4`, `palmo-ui-daemon.dex`) e histórico `undo` |
| `PALMO_DEVICE` | *(não definida)* | Serial padrão do aparelho alvo quando `--device` / MCP `device` for omitido (sobrescrito por serial explícito; ignorado por `palmo devices` / `device_list`) |
| `PALMO_ADB_PATH` | `adb` no `PATH` | Caminho explícito para o binário `adb` |
| `PALMO_SCRCPY_SERVER_PATH` | Auto-detectado em `PALMO_DATA_DIR/bin/scrcpy-server-v3.3.4` | Override manual para um binário local `scrcpy-server` v3.x |
| `PALMO_FFMPEG_PATH` | `ffmpeg` no `PATH` | Override manual do `ffmpeg` para decodificação de frames via `scrcpy` |
| `PALMO_UI_DAEMON` | `auto` | Controla o daemon residente opcional de UI (`auto`: usa se o `.dex` existir; `on`: habilita explicitamente; ambos fazem fallback seguro para `uiautomator dump` se ele faltar ou falhar; `off`: desativa) |
| `PALMO_PERSISTENT_SHELL` | ligado | Reaproveita um canal de shell ADB para comandos sequenciais; defina `off` (ou `0` / `false`) para desativar |
| `PALMO_UI_DAEMON_PATH` / `PALMO_UI_DAEMON_SHA256` | Auto-detectado em `PALMO_DATA_DIR/bin/palmo-ui-daemon.dex` (+ sidecar `.sha256`) | Override manual de caminho e verificação SHA-256 opcional para `palmo-ui-daemon.dex` |
| `PALMO_FORCE_STRICT` | *(não definida)* | Defina como `1` ou `true` para travar o modo `strict` no host e recusar `--mode open` / `guardMode: "open"` |

---

## Desenvolvimento e Testes

Todos os testes automatizados rodam em sandbox isolado com mocks e `os.tmpdir()` — nunca acessam hardware real, `:5037` ou rede:

```bash
npm run lint
npm run typecheck
npm run build
npm test
```

## Aprofunde-se

- [`docs/architecture.md`](./docs/architecture.md) — Camadas do sistema, transporte ADB/scrcpy, guarda de privacidade, sandbox de armazenamento, debloat, perfis e contrato MCP
- [`docs/realtime-architecture.md`](./docs/realtime-architecture.md) — Otimizações de phone-use em tempo real, daemon residente `app_process`, estabilização inteligente e shell persistente
- [`android-helper/README.md`](./android-helper/README.md) — Como compilar (Windows, Linux, macOS) e verificar `palmo-ui-daemon.dex` localmente com JDK 17+ e Android `d8`
- [`SECURITY.md`](./SECURITY.md) — Modelo de ameaças, modo `strict`, `PALMO_FORCE_STRICT=1`, exceções HTTPS e reporte de vulnerabilidades
- [`skills/palmo/SKILL.md`](./skills/palmo/SKILL.md) — Skill portável em 3 níveis pronta para qualquer cliente MCP
- [`docs/linux-server-24x7.md`](./docs/linux-server-24x7.md) — Guia opcional para host Linux 24/7 com `systemd` e isolamento de usuário/rede
- [`AGENTS.md`](./AGENTS.md) — Guia para contribuidores e agentes de código, sandbox de testes e higiene MIT
- [`llms.txt`](./llms.txt) — Índice compacto do repositório legível por máquinas
- [`LICENSE`](./LICENSE) — Licença MIT
