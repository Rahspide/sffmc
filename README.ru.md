<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
  <img src="docs/assets/logo.svg" alt="SFFMC" width="140" />
</picture>

# SFFMC

Плагины OpenCode для workflow, памяти и безопасной работы с инструментами.

</div>

## С чего начать

| Хочу | Читать |
|---|---|
| Установить SFFMC | [Руководство по установке](./docs/install.md) |
| Настроить первый workflow | [Начало работы](./docs/getting-started.md) |
| Писать и отлаживать workflow | [Workflow и MCP](./docs/dynamic-workflow.md) |
| Понять структуру пакетов | [packages/](./packages) |
| Посмотреть изменения | [Changelog](./CHANGELOG.ru.md) |

## Установка

```bash
git clone https://github.com/Rahspide/sffmc.git ~/.sffmc/plugins/sffmc
cd ~/.sffmc/plugins/sffmc
bun install --frozen-lockfile
./bin/sffmc init --yes
```

Перезапустите OpenCode и выполните `./bin/sffmc doctor`.

## Пакеты

| Пакет | Роль |
|---|---|
| [runtime](./packages/runtime) | Движок workflow |
| [memory](./packages/memory) | Контекст между сессиями |
| [safety](./packages/safety) | Правила безопасности |
| [cognition](./packages/cognition) | Max mode, compose skills, health |
| [utilities](./packages/utilities) | Общая библиотека, не плагин |

Cognition поставляется как три каталога плагинов: `max-mode`, `compose`, `health`.

## Требования

OpenCode 2.4.x, Bun 1.4.x, `jq` для `sffmc init`. Публикация в npm пока не готова; устанавливайте из клона.

<div align="center"><sub>v0.17.0 · <a href="./LICENSE">MIT</a> · <a href="./README.md">English</a></sub></div>
