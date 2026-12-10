# Documentação Oficial — OFFY Music Player

<div align="center">

<img src="./.github/assets/logo.png" width="96" alt="OFFY Logo" />

**Reprodutor de música desktop sem anúncios, com letras sincronizadas por sílaba, equalizador de 10 bandas e sessões Jam em tempo real.**

[![Versão](./.github/assets/version-badge.svg)](https://github.com/Gebe-0/offy-app/releases/latest)
[![Plataforma](https://img.shields.io/badge/Plataforma-Windows%20%7C%20Linux%20%7C%20macOS-0284C7?style=for-the-badge)](https://github.com/Gebe-0/offy-app)
[![Discord Suporte](https://img.shields.io/badge/Suporte%20Discord-@arlw__-5865F2?style=for-the-badge&logo=discord&logoColor=white)](https://discord.com)
[![Editor](https://img.shields.io/badge/Editor-GEBE--OFFY-10B981?style=for-the-badge)](https://github.com/Gebe-0/offy-app)

</div>

---

## Índice

1. [Visão Geral e Arquitetura](#1-visão-geral-e-arquitetura)
2. [Motor de Áudio e Streaming](#2-motor-de-áudio-e-streaming)
3. [Equalizador de 10 Bandas, Velocidade e Pitch](#3-equalizador-de-10-bandas-velocidade-e-pitch)
4. [Sistema de Jam (Sessões Coletivas)](#4-sistema-de-jam-sessões-coletivas)
5. [Letras Sincronizadas (Karaokê)](#5-letras-sincronizadas-karaokê)
6. [Biblioteca, Playlists e Importação](#6-biblioteca-playlists-e-importação)
7. [Discord Rich Presence (RPC)](#7-discord-rich-presence-rpc)
8. [Atalhos de Teclado](#8-atalhos-de-teclado)
9. [Perguntas Frequentes (FAQ)](#9-perguntas-frequentes-faq)
10. [Suporte e Comunidade](#10-suporte-e-comunidade)

---

## 1. Visão Geral e Arquitetura

O **OFFY** (`v3.5.4`) é um reprodutor de música desktop construído em Electron + React + TypeScript, integrado a uma API própria em Fastify + PostgreSQL (`https://api.cloudfy.shop`). Para documentação técnica detalhada do cliente desktop em inglês, veja [apps/client/README.md](./apps/client/README.md) e os guias em [apps/client/docs/](./apps/client/docs/STORAGE.md).

### Estrutura do Monorepo

```text
offy-app/
├── apps/
│   ├── api/            # Servidor Fastify + PostgreSQL — Auth, Catálogo, Letras, Jam, Social, Billing
│   └── client/         # Cliente Desktop OFFY v3.5.4 (Electron + React + Vite + Tailwind CSS; workspace pnpm próprio)
├── packages/
│   ├── core/           # Módulos compartilhados de resolução InnerTube, busca e streaming
│   └── contracts/      # Contratos e tipos TypeScript compartilhados entre API e cliente
├── migrations/         # Migrações SQL versionadas do PostgreSQL
├── scripts/            # Scripts de manutenção e automação
└── DOCUMENTATION.md    # Esta documentação do ecossistema
```

### Arquitetura de Alto Nível

```mermaid
flowchart TD
    Client["OFFY Desktop (Electron + React)"]
    API["OFFY Backend API (Fastify)"]
    DB[("PostgreSQL 16")]
    CDNs["YouTube / SoundCloud CDNs"]
    Discord["Discord Desktop App (IPC)"]
    Lyrics["Provedores de Letras (bLyrics, Unison, Portato, Binimum, LRCLIB)"]

    Client -->|Autenticação, Playlists, Jam SSE| API
    API -->|Persistência e Cache| DB
    API -->|Resolução de Letras| Lyrics
    Client -->|Streaming Direto de Áudio| CDNs
    Client -->|Rich Presence em Tempo Real| Discord
```

> [!NOTE]
> **Zero Proxy de Áudio:** O servidor da API não retransmite o fluxo de áudio. O cliente desktop negocia e reproduz o áudio diretamente das CDNs (YouTube / SoundCloud) ou do cache local em disco (`userData/audio-cache/` via `liner-local://cached-audio/`).

---

## 2. Motor de Áudio e Streaming

- **Resolução no cliente:** Quando necessário, o app desktop negocia streams diretamente usando InnerTube, com um worker isolado de PO Token em partição efêmera.
- **Perfis de fallback:**
  1. `TVHTML5` — Primeiro perfil de fallback para streams com restrição web.
  2. `WEB_REMIX` — Catálogo e metadados do YouTube Music.
  3. `VISIONOS` e `ANDROID_VR` — Perfis alternativos de áudio de alta compatibilidade.
- **Cache temporário em disco (até 3 GB):** Faixas reproduzidas são guardadas em arquivos locais no processo principal (`userData/audio-cache/`) e servidas via `liner-local://cached-audio/<trackId>` para avanço instantâneo (*scrubbing*) sem consumir memória do IndexedDB.
- **Pré-carregamento da próxima faixa:** A música seguinte da fila começa a ser preparada antes do fim da faixa atual para reduzir pausas entre músicas.
- **Segurança no desktop:** As janelas principal e de overlay rodam com `sandbox: true`, isolamento de contexto, guard centralizado de IPC e credenciais cifradas no cofre do sistema operacional (sem gravação em texto puro quando o cofre não está disponível).

---

## 3. Equalizador de 10 Bandas, Velocidade e Pitch

O processamento de áudio roda na **Web Audio API** usando filtros `BiquadFilterNode` em cadeia.

### As 10 Bandas de Frequência

| Frequência | Faixa Sonora    | Efeito no Som                                          |
| :--------- | :-------------- | :----------------------------------------------------- |
| **32 Hz**  | Sub-Bass        | Graves profundos e subgraves                           |
| **64 Hz**  | Bass            | Peso de bumbos e baixos                                |
| **125 Hz** | Low-Mid         | Calor e corpo da mixagem                               |
| **250 Hz** | Médios Graves   | Transição entre graves e vocais                        |
| **500 Hz** | Médios          | Clareza de instrumentos acústicos                      |
| **1 kHz**  | Médios Centrais | Presença dos vocais principais                         |
| **2 kHz**  | Upper-Mid       | Ataque de guitarras, caixas de bateria e dicção vocal  |
| **4 kHz**  | Presença        | Clareza e definição geral                              |
| **8 kHz**  | Brilho          | Detalhes de pratos e agudos                            |
| **16 kHz** | Arejo (Air)     | Extensão aguda e espacialidade                         |

### Presets e Controles Adicionais

- **24 presets integrados** (incluindo Flat, Bass Boost, Vocal Focus, Eletrônica, Rock, Acústico, Jazz, Clássico e outros) + suporte para criar até **12 presets personalizados**.
- Controles extras de **Pré-amp**, **Reforço de Graves (Bass Boost)** e **Reverb**.

### Velocidade e Pitch

- Controle de velocidade entre **0.5x e 2.0x** com opção de **preservar o tom original** ou alterar velocidade e pitch em conjunto (efeito *nightcore* / *slowed*).

---

## 4. Sistema de Jam (Sessões Coletivas)

O **OFFY Jam** sincroniza a reprodução de músicas entre um anfitrião (*host*) e convidados em tempo real. Faixas locais importadas do computador não entram na fila da Jam, pois só existem no disco de quem as importou.

```mermaid
sequenceDiagram
    autonumber
    actor Host as Anfitrião da Jam
    participant API as Backend Jam (HTTP + SSE)
    actor Guest as Convidado

    Host->>API: POST /v1/jam/create
    API-->>Host: Sala criada (código de 6 caracteres)
    Guest->>API: POST /v1/jam/:code/join
    Guest->>API: POST /v1/jam/:code/ticket
    API-->>Guest: Ticket temporário de SSE
    Guest->>API: GET /v1/jam/:code/stream?ticket=...
    API-)Guest: Evento SSE: init (estado inicial + fila)
    Host->>API: POST /v1/jam/:code/sync (Play/Pause/Seek/Faixa)
    API-)Guest: Evento SSE: sync
    Guest->>Guest: Corrige deriva de tempo automaticamente
```

### Recursos da Jam

- **Código curto de 6 caracteres** e link direto para convidar participantes.
- **Permissão de controle (`allowGuestControl`):** O anfitrião decide se os convidados podem controlar a reprodução e a fila ou apenas acompanhar a sessão.
- **Eventos SSE e resiliência:** A sala propaga os eventos `init`, `sync`, `settings_updated`, `queue_updated` e `jam_closed`, com fallback automático de verificação a cada 4 segundos e re-sincronização ao focar a janela.
- **Contador ao vivo e notificações:** Exibe a quantidade de ouvintes conectados e avisa quando participantes entram ou saem da sala.

---

## 5. Letras Sincronizadas (Karaokê)

### Ordem de Resolução de Letras

As letras são buscadas em cascata por ordem de precisão e preenchimento (priorizando sincronização por palavra/sílaba antes de cair para linha por linha ou texto simples):

1. **bLyrics (Better Lyrics):** Letras sincronizadas palavra por palavra (TTML).
2. **Unison:** Pareamento direto pela faixa.
3. **Portato e Binimum:** Catálogos complementares com alta cobertura internacional.
4. **LRCLIB Synced:** Sincronização linha por linha.
5. **LRCLIB Plain:** Texto simples sem marcação de tempo como último fallback.

### Tela Cheia (*Fullscreen Player*)

- Ative com a tecla <kbd>F</kbd> ou pelo botão de tela cheia no player.
- Fundo animado com **WebGL Shaders** adaptados às cores da capa do álbum.
- Rolagem automática acompanhando o trecho atual e tradução de letras quando disponível.

---

## 6. Biblioteca, Playlists e Importação

### Isolamento de Contas

Cada conta mantém suas curtidas, playlists, histórico e preferências isolados. Ao trocar de conta ou deslogar, o aplicativo limpa os estados da sessão anterior para evitar mistura de dados.

### Importador de Playlists

Importe playlists e faixas a partir de links públicos de:

- **Spotify**
- **Apple Music**
- **YouTube e YouTube Music**
- **Deezer**
- **SoundCloud**

---

## 7. Discord Rich Presence (RPC)

Quando o Discord desktop está aberto na mesma máquina, o OFFY pode exibir no seu perfil:

- Nome da música, artista, capa do álbum e tempo restante da faixa atual.
- Botão rápido para abrir ou visualizar a faixa reproduzida.

Você pode ativar ou desativar o Discord Rich Presence em **Configurações → Integrações**.

---

## 8. Atalhos de Teclado

| Tecla / Atalho                                                 | Ação                                                      |
| :------------------------------------------------------------- | :-------------------------------------------------------- |
| <kbd>Espaço</kbd>                                              | Play / Pausar                                             |
| <kbd>Ctrl</kbd> + <kbd>→</kbd> / <kbd>Cmd</kbd> + <kbd>→</kbd> | Próxima música                                            |
| <kbd>Ctrl</kbd> + <kbd>←</kbd> / <kbd>Cmd</kbd> + <kbd>←</kbd> | Música anterior                                           |
| <kbd>→</kbd>                                                   | Avançar 5 segundos                                        |
| <kbd>←</kbd>                                                   | Retroceder 5 segundos                                     |
| <kbd>↑</kbd> / <kbd>↓</kbd>                                    | Aumentar / diminuir volume (5%)                           |
| <kbd>M</kbd>                                                   | Mutar / desmutar                                          |
| <kbd>F</kbd>                                                   | Abrir / fechar tela cheia com letras                      |
| <kbd>Q</kbd>                                                   | Abrir / fechar fila de reprodução                         |
| <kbd>L</kbd>                                                   | Curtir / descurtir faixa atual (com o app focado)         |
| <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>L</kbd>               | Curtir / descurtir faixa atual (atalho global do sistema) |
| <kbd>/</kbd> ou <kbd>Ctrl</kbd> + <kbd>K</kbd> / <kbd>Cmd</kbd> + <kbd>K</kbd> | Focar na barra de busca                     |
| <kbd>Esc</kbd>                                                 | Fechar modais, fila ou tela cheia                         |

---

## 9. Perguntas Frequentes (FAQ)

<details>
<summary><b>1. A música parou de tocar ou está sem som. O que fazer?</b></summary>
Confirme se a saída de áudio do sistema está ativa, se o app não está mutado (<kbd>M</kbd>) e se o volume está acima de 0%. Se o problema continuar, avance para a próxima faixa ou use o diagnóstico de rede em Configurações.
</details>

<details>
<summary><b>2. A Jam ficou fora de sincronia com os amigos. Como alinhar?</b></summary>
Volte o foco para a janela do OFFY para disparar a re-sincronização automática. Se necessário, o anfitrião pode pausar e retomar (<kbd>Espaço</kbd>) para realinhar todos os participantes.
</details>

<details>
<summary><b>3. Por que uma música específica não exibiu letra?</b></summary>
O OFFY percorre a cascata de provedores em ordem (bLyrics, Unison, Portato, Binimum e LRCLIB). Lançamentos muito recentes, remixes não oficiais ou gravações ao vivo podem ainda não existir nesses catálogos.
</details>

<details>
<summary><b>4. Como limpar o cache e liberar espaço sem perder minhas curtidas?</b></summary>
Abra <b>Configurações → Armazenamento</b> e escolha as categorias que deseja limpar (como cache de áudio, capas ou letras). Limpar as categorias de downloads offline remove apenas os arquivos baixados no disco, sem descurtir músicas nem apagar playlists da conta. Veja detalhes em <a href="./apps/client/docs/STORAGE.md">STORAGE.md</a>.
</details>

---

## 10. Suporte e Comunidade

Encontrou um erro ou precisa de ajuda? Entre em contato pelo Discord ou abra uma issue no repositório:

<div align="center">

**Discord Oficial de Suporte: `@arlw_`**

[![Adicionar no Discord](https://img.shields.io/badge/Abrir%20Discord-arlw__-5865F2?style=for-the-badge&logo=discord&logoColor=white)](https://discord.com)
[![GitHub Issues](https://img.shields.io/badge/GitHub-Issues-181717?style=for-the-badge&logo=github&logoColor=white)](https://github.com/Gebe-0/offy-app/issues)

</div>

> [!TIP]
> **Ao relatar um problema, informe:**
>
> 1. A versão instalada do OFFY (ex.: `3.5.4`).
> 2. Seu sistema operacional (ex.: Windows 11).
> 3. O que você fez e o que aconteceu em seguida.

---

<div align="center">

**GEBE - OFFY** • 2026

</div>
