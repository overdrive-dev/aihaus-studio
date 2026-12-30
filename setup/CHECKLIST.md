# Checklist do Titular (Setup Inicial & Piloto)

## Pré-requisitos
- [ ] Node.js 22+ instalado (`node -v`)
- [ ] Git instalado e autenticado (`git --version`)
- [ ] Pelo menos 1 harness/CLI configurado
- [ ] `npm test` passando neste repositório

## Segurança & Vault Local
- [ ] Vault inicializado em `~/.aihaus-vault/` (fora do Git)
- [ ] Passphrase forte guardada fora da máquina/repositório (gerenciador de senhas)
- [ ] Nenhuma chave de API ou senha colada em chat de agente
- [ ] `vault doctor` retornou `status: "healthy"`
- [ ] `vault check-expiry --days 14` configurado para revisão periódica

## Configuração Privada da Agência
- [ ] `~/.aihaus-agency/agency-profile.json` preenchido com suas organizações e projetos
- [ ] `~/.aihaus-agency/model-hierarchy.json` preenchido com cadeia `1 → 2 → 3` e diversidade de provedor
- [ ] Workflow visual revisado (`~/.aihaus-agency/workflow.html`)
- [ ] Contratos ICM compilados (`translate-jornada`)

## Piloto Ativo (Dia 1)
- [ ] 1 projeto piloto escolhido (recomendado: **Simples** ou **Padrão**)
- [ ] Somente rotinas do **Piloto Ativo** ligadas (PM Global diário 18h, Vigia 10–30m, Otimizador diário + Prune 0-IA)
- [ ] Rotinas da **Fase 2** mantidas desligadas até o piloto completar 1 semana estável
- [ ] Teste ponta a ponta: 1 tarefa trivial (Via Rápida) + 1 consulta de acompanhamento sem acordar workers
