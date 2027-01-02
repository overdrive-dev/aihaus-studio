# Checklist do Titular (Setup Inicial & Piloto)

## Pré-requisitos
- [ ] Node.js 22+ instalado (`node -v`)
- [ ] Git instalado e autenticado (`git --version`)
- [ ] Pelo menos 1 harness/CLI configurado
- [ ] `npm test` passando neste repositório

## Segurança & Vault Local
- [ ] `~/.aihaus-agency/vault-refs.json` contém só referências e metadados. O Titular executou `setup/scripts/setup-vault.ps1` ou `setup/scripts/setup-vault.sh` em terminal privado.
- [ ] Vault inicializado em `~/.aihaus-vault/` (fora do Git)
- [ ] Passphrase forte guardada fora da máquina/repositório (gerenciador de senhas)
- [ ] Nenhuma chave de API ou senha colada em chat de agente
- [ ] O Titular conferiu `vault list` e `vault doctor` com `healthy` e `decrypted_checked: true`
- [ ] `vault check-expiry --days 14` configurado para revisão periódica

## Configuração Privada da Agência
- [ ] `~/.aihaus-agency/agency-profile.json` preenchido com suas organizações e projetos
- [ ] No Orca, catálogo consultado com `orca agent models --json` antes de montar a hierarquia
- [ ] `~/.aihaus-agency/model-hierarchy.json` validado com `model-validate`, cadeia `1 → N` (até 10 backups), diversidade de provedor e `min_effort` por papel, preservando o piso crítico
- [ ] Workflow visual revisado (`~/.aihaus-agency/workflow.html`)
- [ ] Contratos ICM compilados (`translate-jornada`)

## Observabilidade de produto (opcional)
- [ ] Sem adesão, confirme a ausência de bloco nos dois níveis ou use `enabled: false` no projeto para excluí-lo da configuração da organização.
- [ ] Valide os provedores e `routing: "po"` com `observability-validate --config config.json` e confira os caminhos em `blocks`.
- [ ] Se habilitada, escolha `automation_precheck` (padrão, precheck agendado sem IA no PO) ou, para alto volume, `org_watcher_bot` (um `Watcher — <Org>`).
- [ ] Simule um evento e sua repetição. Confirme leitura apenas, criticidade e uma única proposta ao PO do projeto, sem segredos ou edição de código/infra. O SRE Infra cuida apenas de infraestrutura.

## Piloto Ativo (Dia 1)
- [ ] Simule o [fluxo de dúvidas](../docs/ROUTINES-AND-GOVERNANCE.md#fluxo-de-dúvidas) com e sem `needs_you_spoc`. Com PM Global, confirme um só card aberto por ele, resposta com referência, rejeição de repasse sem origem e continuidade da fila. Sem o campo, PO ou SRE assume o contato.
- [ ] Confira [`autonomy_policy`](SETUP-WITH-LLM.md#política-de-autonomia) na raiz e nos projetos. Simule entrega em homologação com revisão independente e recibo, ressalva como nova tarefa e produção em `Needs you` com 3 opções.
- [ ] Simule um handoff antigo exigindo `Needs you` para merge verde em dev/homologação fora de §4. O PO segue sozinho ou pede segunda conferência técnica ao PM Global, sem envolver o Titular. Handoffs novos nunca exigem esse card.
- [ ] Durante o teste de 7 dias, confirme `Needs you` antes de mudar o Core (C1). Confira baseline JSON, isolamento, Tribunal 3/3, testes determinísticos, recibo antes/depois e critério de consolidação ou reversão. Sem prova ou com troca ambígua, exija nova decisão.
- [ ] 1 projeto piloto escolhido (recomendado: **Simples** ou **Padrão**)
- [ ] Registrada a [escolha das quatro partes](SETUP-WITH-LLM.md#melhoria-recursiva). Confira apenas as partes autorizadas. Somente rotinas do **Piloto Ativo** autorizadas pelo Titular. PM Global às 18h e Vigia de projeto a cada 10–30 min.
- [ ] Conferidos os [três modelos do blueprint](harnesses/orca.md#5-iniciar-o-piloto). O Otimizador roda `optimizer-report --summary` a cada hora, em leitura, com uma linha se saudável. Às 21h só a diária audita L4, sessões autorizadas, lições, `memory-prune` e `soul-audit`. Propostas vão ao PM Global com 3 opções.
- [ ] Rotinas da **Fase 2** mantidas desligadas até o piloto completar 1 semana estável
- [ ] No Orca, `watchdog-state.json` inicializado e alimentado com os dados do piloto
- [ ] Uma [coleta do Vigia](../docs/ROUTINES-AND-GOVERNANCE.md#coleta-do-vigia) por host com `--collect --precheck`, timeout de 180 s e perfil privado. Confira `observed.sources`, `last_alerts` e o silêncio na repetição. Mantenha os Vigias por projeto sem `--collect`.
- [ ] Bots com as regras comuns de `core/roles/templates/SOUL.md`. Confirme `spec-check --spec-file`, a guarda `watchdog --worktree` e o recibo de `p02` por rodada.
- [ ] Defina um perfil compartilhado por host, com `host_limits` e estado privado fora do Git. Confira `hold --profile "<perfil.json>" --operation status` e a fila `heavy-run` para testes. Use `--reserve reviewer` só para revisão somente leitura e `--reserve worker` nos demais casos.
- [ ] Teste ponta a ponta com uma tarefa trivial via PM Global → PO e uma consulta de acompanhamento sem acionar workers
- [ ] Cada prompt de worker começou pelas quatro camadas (C1 papel, C2 organização, C3 projeto, C4 memória do papel no projeto) e o `worker_done` incluiu **Lições novas**
- [ ] No Orca, o Otimizador só buscou sessões autorizadas após `orca search --index-status --json` indicar `enabled: true` e indexação concluída. Sem índice, registrou a lacuna e prosseguiu com L4.
