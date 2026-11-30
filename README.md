# MANSUR AI OS

Локальная текстовая версия на основе React-интерфейса JARVIS. Диалоги сохраняются в SQLite. Обычный запуск использует MockProvider, который показывает передачу ответа по частям без сети и аккаунтов.

## Windows 11

Начните с установки Node.js 24, скачивания ZIP и первого диалога в локальном режиме. [Пошаговая инструкция для Windows 11](docs/WINDOWS_11_FIRST_RUN.md)

## Подключение OpenAI

По умолчанию можно проверять все возможности интерфейса с MockProvider. После отдельного решения об использовании облачного сервиса задайте пароль локальной сессии, проектный API-ключ и ID доступной модели с поддержкой Responses API. Значения вводятся в текущем PowerShell, без сохранения в Git или сборку.

```powershell
$env:MANSUR_PROVIDER = 'openai'
$env:MANSUR_OPENAI_MODEL = Read-Host 'ID модели Responses API'
$env:OPENAI_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Проектный API-ключ OpenAI' -AsSecureString)).Password
npm.cmd start
```

После остановки очистите переменные.

```powershell
Remove-Item Env:OPENAI_API_KEY, Env:MANSUR_LOCAL_PASSWORD, Env:MANSUR_PROVIDER, Env:MANSUR_OPENAI_MODEL -ErrorAction SilentlyContinue
```

Используйте отдельный проектный ключ с минимально необходимыми полномочиями. Ключ никогда не требуется для сборки frontend. Адаптер отправляет инструкции и ограниченный текстовый контекст хода в OpenAI. `store: false` относится к состоянию Responses. Политика обработки и хранения поставщика применяется отдельно. [OpenAI Data Controls](https://developers.openai.com/api/docs/guides/your-data)

## Проверки и границы

```sh
npm run lint
npm test
npm run build
npm audit --package-lock-only
```

Этап 1 поддерживает одну локальную учётную запись и один выполняющийся ход одновременно. Токен сессии живёт в памяти вкладки. После обновления страницы потребуется повторный вход. Голос, внешние каналы и доступ к локальным ресурсам через инструменты запланированы на последующие этапы.

- [Архитектура и будущие интеграции](docs/ARCHITECTURE.md)
- [Безопасность](docs/SECURITY.md)
- [План и критерии приёмки](docs/ROADMAP.md)
- [Компоненты исходного JARVIS](docs/LEGACY_COMPONENTS.md)

## Лицензия

Производная от [JARVIS](https://github.com/adewaskar/jarvis), copyright © 2026 Aditya Dewaskar. Исходный [текст MIT](LICENSE) сохранён. Музыка из исходного проекта хранится вместе с [атрибуцией Kevin MacLeod](public/audio/CREDITS.md).
