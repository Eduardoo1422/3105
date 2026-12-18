# RELATÓRIO — Missão 19: Compilação real do ZROK EXTERNAL via GitHub Actions

**Data:** 2026-12-17
**Branch original:** `fix/missao-9-licencas-e-estabilidade`
**HEAD:** `afdbb71c33265b4cbf65caceafdfc547e5a8a9f5`
**Branch de destino (trabalho):** `build/missao-19-ipa` (criada; a branch original foi preservada)
**Classificação final:** **D** (BLOQUEADO) — build não executado; push aguardado autorização

---

## 1. Objetivo

Compilar o app iOS ZROK EXTERNAL via GitHub Actions (runner macOS) **com o estado atual do working tree** (incluindo as 13 alterações Swift locais da Missão 18), validar os 13 arquivos Swift modificados e gerar um IPA. NÃO foi feito push (aguardando autorização).

## 2. Estado do repositório (confirmado)

| | Antes | Depois |
|---|---|---|
| Branch | `fix/missao-9-licencas-e-estabilidade` | idem (inalterada) |
| HEAD | `afdbb71c33265b4cbf65caceafdfc547e5a8a9f5` | idem (inalterado) |
| Total de alterações | 120 (45 M + 75 ??, 0 D) | **120 (idem; nenhuma alteração deste passo)** |
| Modificadas | 45 | 45 |
| Não rastreadas | 75 | 75 |
| Deleções | 0 | 0 |

Nenhum arquivo foi modificado, commitado ou removido por esta missão. Os 4 relatórios da Missão 18 continuam como estão.

## 3. Preservação

Backup integral criado em `/home/guest/Zrok-backups/missao-19-20261217/`:

- `ios-antes.tar.gz` (todo o working tree, exceto `.git` e `backend/.env`)
- `head.txt`, `status-antes.txt`, `nao-rastreados-antes.txt`, `SHA256SUMS`

Verificação: `sha256sum -c SHA256SUMS` → **4/4 OK**.

Exclusões deliberadas (segurança): `.git` e `backend/.env` (segredos; o `.env` é gitignored).

Backups anteriores (missão 18, etc.) foram preservados sem alteração.

## 4. Inventário dos arquivos que serão enviados

Lista completa: `/tmp/opencode/missao19/arquivos-a-enviar-final.txt` (**311 arquivos**).

| Categoria | Quantidade |
|---|---|
| Arquivos Swift (73) | 73 |
| Demais arquivos (project, workflows, backend, web, docs, relatórios) | 238 |

Excluídos da lista de envio (por serem desnecessários/segredos):

- `backend/.env` (segredo; gitignored, fora do repo)
- `ThreeOneOSFive.xcodeproj/project.pbxproj.backup` (backup local desnecessário; mantido no repositório, não enviado)

Nenhum `.env`, token, chave privada, certificado ou segredo foi encontrado nos 307 arquivos (auditoria por padrões `api_key|secret|password|bearer|sk-|AKIA|BEGIN CERT`; apenas menções em documentação/código, sem valores).

## 5. Auditoria do workflow

### 5.1 `.github/workflows/ios-build.yml`
- Triggers: push de tags `ios-build/*`; `workflow_dispatch` (inputs: `build_id` obrigatório, `snapshot_ref`, `ios_path`, `scheme`, `use_signing`, `configuration`, `flutter_version`, `jdk_version`, `profile`, `build_number`).
- Job `build`: `runs-on: macos-latest`, timeout 90 min.
- Passos: checkout; checkout do snapshot (se `snapshot_ref`); resolve parâmetros (inputs ou `builder.json` `defaultProfile`); **Setup Xcode** (`maxim-lobanov/setup-xcode@v1`, `xcode-version: latest-stable`); cache de DerivedData; detecção de tipo de projeto (flutter / expo / react-native / kmp / **native**); materialização de xcconfig templates; geração de projeto via XcodeGen (se manifest e sem .xcodeproj); checagem de base configuration; build IPA.
- Caminho **native** (nosso caso: sem pubspec/package.json/Podfile/gradle):
  - Localiza `.xcworkspace`/`.xcodeproj` em `ios_path` (default `.`).
  - **Scheme**: se vazio, auto-detecta (procura scheme chamado `<projeto>`; senão primeiro scheme não-Pods). Para este projeto não há scheme compartilhado; o alvo real é `3105`.
  - `xcodebuild -scheme <scheme> -configuration <config> -destination 'generic/platform=iOS'` para build; se `use_signing=true`, faz `archive` (manual signing via env: `DEVELOPMENT_TEAM`, `PROVISIONING_PROFILE_NAME`, `CODE_SIGN_IDENTITY`, `EXPORT_METHOD`, `APP_BUNDLE_ID`, `EXTENSION_PROFILES`) e `-exportArchive` (ExportOptions.plist) → IPA em `build/<build_id>.ipa`; se `use_signing=false`, gera IPA **unsigned** via `zip` do `.app` (Payload).
- Upload do IPA: `actions/upload-artifact@v7`, path `build/*.ipa`, retention 7 dias.
- Nota: a versão do Xcode não é fixada (`latest-stable`).

### 5.2 `.github/workflows/ios-share.yml`
- Triggers: tags `ios-share/*`; `workflow_dispatch` (inputs: `build_id`, `snapshot_ref`, `ios_path`, `scheme`, `duration`).
- Job `simulator`: `runs-on: macos-latest`; steps: boot do simulador (MobAI CI), Setup Xcode latest-stable, caches, detecção de tipo, xcconfig, XcodeGen, build para o simulador (`xcodebuild ... -destination id=$MOBAI_SIM_UDID`, `CODE_SIGNING_ALLOWED=NO`), e **share** do .app no simulador via `mobai-ci share` (usa o secret `MOBAI_API_KEY`).

### 5.3 `builder.json`
- Template genérico (`project: "Zrok-teste"`), sem `defaultProfile`/profiles. Para builds por tag, os parâmetros caem nos defaults: `ios_path="."`, `scheme` vazio (auto-detect), `use_signing=false`, `configuration=Debug`.
- `ios.bundleId` (`com.apple.mobile.MobileHouseArrest`) confere com o projeto.

## 6. Scheme e target

- Projeto: `ThreeOneOSFive.xcodeproj`; **1 alvo: `3105`** (productName 3105).
- **Não existe nenhum scheme compartilhado** (`xcshareddata`/`.xcscheme` ausentes; confirmado).
- O workflow, sem scheme explícito, tenta primeiro um scheme chamado `ThreeOneOSFive` (nome do projeto) e, na falta, pega o primeiro scheme não-Pods (provavelmente o autocriado `3105`).
- **Recomendação explícita**: para este build, passar `scheme=3105` (via input do `workflow_dispatch`) ou criar um scheme compartilhado. A ausência de scheme compartilhado é uma fragilidade a tratar.

## 7. Assinatura

- Projeto: `CODE_SIGN_STYLE = Automatic`, `CODE_SIGN_ENTITLEMENTS = ""`, sem team, bundle id `com.apple.mobile.MobileHouseArrest`.
- O workflow suporta build **unsigned** (`use_signing=false` → IPA via zip do .app) e build **signed** manual (`use_signing=true` → archive + exportArchive, exigindo env/secrets: `DEVELOPMENT_TEAM`, `PROVISIONING_PROFILE_NAME`, `CODE_SIGN_IDENTITY`, `EXPORT_METHOD`, `APP_BUNDLE_ID`, `EXTENSION_PROFILES`).
- Nenhum certificado/provisioning foi inventado; nada foi configurado.

## 8. Branch de destino

- Criada (ref apenas, sem checkout): `build/missao-19-ipa` @ `afdbb71`.
- Branch original `fix/missao-9-licencas-e-estabilidade` preservada em `afdbb71`.
- Estratégia de transporte: commit da working tree na branch `build/missao-19-ipa`, push dela (autorização necessária). Alternativa: `workflow_dispatch` com `snapshot_ref` (o workflow tem step "Checkout working-tree snapshot" que faz `git fetch` do ref e `git checkout --force`).

## 9. Situação

- Build **não executado** (push aguardado).
- Os 13 Swift modificados da Missão 18 serão incluídos (estão nos 307 arquivos enviados).

---

*Relatórios complementares (pendentes de execução):* `RESULTADO_BUILD_IOS_19.md`, `AUDITORIA_IPA_19.md`, `CORRECOES_COMPILACAO_19.md`.
