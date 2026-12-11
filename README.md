# NexChat

Chat de atendimento do ecossistema Nexcon, em separação do Nexcon Consignado.

## Arquitetura
- App web: React + TypeScript + Vite.
- Banco: projeto Supabase **próprio**. SQL em `supabase/migrations/`, aplicado manualmente.
- Multi-tenant: toda tabela tem `organization_id` (o mesmo id do escritório na conta central), e as chaves compostas impedem ligar dados de organizações diferentes.
- Tabelas: `organizations`, `members`, `contacts`, `conversations`, `participants`, `messages`.
- Papéis: `ADMIN`, `SUPERVISOR`, `AGENT`.
- Ligação com outros produtos: `external_ref_type` + `external_ref_id`, sem chave estrangeira.

Quem vê o quê: canais da equipe, todos os membros; atendimentos, supervisão e participantes; conversas diretas, só participantes.

## Rodar
```
cp .env.example .env.local    # URL e chave pública do projeto do NexChat
npm ci
npm run dev                   # http://127.0.0.1:5175
npm run typecheck && npm test && npm run build
```

## Banco
Cole `supabase/migrations/0001_base.sql` no SQL Editor do projeto do NexChat e execute uma vez. O arquivo se recusa a rodar no banco do Consignado ou do Sign.

## Migração dos dados do Consignado
```
npm run migrate               # simulação, não grava nada
npm run migrate -- --apply    # grava no NexChat
```
Exige `SOURCE_SUPABASE_URL`, `SOURCE_SERVICE_ROLE_KEY`, `TARGET_SUPABASE_URL` e `TARGET_SERVICE_ROLE_KEY` definidas só no terminal. A origem é apenas lida. Pode ser repetida: o que já existe é ignorado (alterações posteriores em registros já copiados não são atualizadas). CPF não é copiado. Rodar na produção exige autorização do responsável.

## Ainda não feito
- Integração e login único com o Consignado (Fases 3 e 4).
- Caixa de entrada, filas, tags e anexos (Fase 5).
- Canal WhatsApp (as tabelas entram com a camada `ChannelProvider`, Fase 6).
