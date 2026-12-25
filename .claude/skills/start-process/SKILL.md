---
name: skill-start-process
description: "Запусти бизнес-процесс — запуск процесса ELMA365 по коду"
argument-hint: <раздел> <код_процесса> [параметры]
allowed-tools:
  - Bash
  - Read
---

# /skill-start-process — Запусти бизнес-процесс

Запускает бизнес-процесс в ELMA365 по его коду с опциональными параметрами контекста.

## Алгоритм

1. Получи раздел и код процесса. Если известен только раздел, найди код через `get_processes`
2. Если нужно — запроси входные параметры
3. Вызови `start_process` с разделом (`namespace`), кодом и контекстом
4. Покажи результат запуска

## Формат ответа

```
## Процесс запущен

- Раздел: sales
- Код: approval_flow
- ID экземпляра: abc-123-def
- Состояние: exec
- Контекст: { "amount": 50000 }
```

## Примеры

```
/skill-start-process sales approval_flow
/skill-start-process hr onboarding {"employee": "Иванов"}
```
