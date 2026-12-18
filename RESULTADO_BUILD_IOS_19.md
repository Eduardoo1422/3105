# RESULTADO BUILD IOS — Missão 19

**Status:** NÃO EXECUTADO (pendente de autorização de push).

O build real via GitHub Actions não foi disparado: a Missão 19 parou após a preparação, aguardando autorização explícita para o primeiro push.

## Pendente

- Branch de destino: `build/missao-19-ipa`
- Snapshot ref (via `workflow_dispatch` com `snapshot_ref`): disponível
- Runner: macos-latest; Xcode: latest-stable (não fixado)

## Conteúdo esperado (para preencher após o build)

- Resultado do job `build` em `.github/workflows/ios-build.yml`.
- Existência do IPA (`build/<build_id>.ipa`).
- Bundle Identifier: `com.apple.mobile.MobileHouseArrest`.
- Versão/build number.
- Arquiteturas incluídas.
- Assinatura (unsigned ou manual).

Detalhes em `RELATORIO_MISSAO_19.md`.
