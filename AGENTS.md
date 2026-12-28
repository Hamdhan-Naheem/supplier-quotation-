# Project instructions

## Where to work

- Keep all source code, tests, fixtures, configuration, and project documentation in `C:\Users\TS-0004\Desktop\quatation-rag`.
- Read [the system architecture](docs/system-architecture.md) and [the project tracker](docs/project-tracker.md) before starting a task. The architecture is the design reference. Use the tracker to record task progress and open decisions.

## How to build

- Work on one tracker task at a time. Keep each task to two or three changed project files at most, including the tracker, tests, configuration, and lockfiles. A one-file change is fine.
- If the work needs more than three changed files, split it into smaller tracker tasks with a check for each step. Keep unrelated edits out of the task.
- Set the current task to **In progress** when work starts. Set it to **Completed** after the expected check passes, and record the result in the tracker. Use **Blocked** with the reason when work cannot continue.
- Use readable TypeScript with clear names. Prefer direct code and reuse existing logic where it fits. Explain the purpose of each changed file and give a command, request, or example the user can use to verify the task.
- End each implementation step with a short review summary so the user can inspect the changes before the next step. Continue through multiple steps only when the user asks to do so.
- Record design decisions that affect behavior in the tracker. Bring choices that change the agreed scope to the user before implementing them.

## V1 scope

- Use TypeScript for the API and worker, PostgreSQL for durable records, Qdrant for document search, Redis for caching and shared coordination, and private storage for original files.
- Accept English text-based PDFs and DOCX. Use Postman to check the API during development.
- Keep source references and quotation version boundaries across extraction, comparison, retrieval, and chat. Use decimal-safe arithmetic and explicit currencies for prices.
- Use LangChain for the conversational agent and keep the initial three tools read-only. Check access and quote readiness in backend code.
