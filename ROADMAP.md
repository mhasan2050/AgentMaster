# Product roadmap

This list captures the intended platform components. Items marked planned are not implemented or promised for a specific release. Prioritize and validate customer requirements, licensing, and security before implementation.

## Available in the demo MVP

- [x] One customer per deployment, with isolated Compose project and database volume.
- [x] Standalone administrator sign-in; starter agents and custom text-generation roles.
- [x] Simulated provider and operator-configured direct OpenAI/Anthropic adapters.
- [x] Estimated customer and per-agent monthly budgets, usage reservations, trend, and manual uncertain-charge reconciliation.
- [x] Basic application audit events and repeatable VM Compose configuration.
- [x] Local administrator, operator, and auditor accounts with session revocation and optional TOTP MFA with one-time recovery codes.
- [x] Optional Microsoft Entra ID sign-in for individually approved tenant/object IDs, tested with a mock identity provider.
- [x] CLI to generate isolated per-customer Compose environment files and credentials (manual deployment).
- [x] Local password change with reauthentication, MFA when enabled, and session revocation.
- [x] Searchable, paginated audit history with actor and target fields for new events and CSV export of loaded records.
- [x] Console-managed connections with per-agent assignment, optional operator use, connection tests and encrypted credentials: Microsoft 365 mail, IMAP, Jira Cloud, SharePoint, mounted files and network shares, Amazon S3 and S3-compatible storage, Azure Blob Storage.
- [x] Remote MCP server connections (Streamable HTTP, static credential) with administrator-reviewed, pinned tool lists; CRM and accounting are reached this way.
- [x] Tool-using agent runs with fixed step, tool-call and result-size limits, worst-case budget reservation and per-run tool activity.
- [x] Approval queue for data-changing actions (send email, Jira comment/create, approval-gated MCP tools), performed exactly once after an administrator approves.

## Initial production target

- Customer-owned single VM with monitored backups and documented recovery. This is not a highly available architecture.
- Microsoft Entra ID and Microsoft 365: selected SharePoint document reading and search, selected mailbox reading, email drafting, and email sending subject to approval.
- Both delegated user access and explicitly scoped agent service identities are required. Mailbox reading, search, drafting, approval-gated sending and SharePoint file reading work through customer-created application identities; delegated user access and automatic identity provisioning are not implemented, and none of the Microsoft paths has been validated against a real tenant.
- Real test resources and independent security assessment are required before a production-readiness claim.

## Customer onboarding and operations

- [ ] Customer provisioning UI, instance registry, trial lifecycle, automated deprovisioning, release management, and automated deployment without code forks.
- [ ] VM bootstrap and secure reverse proxy automation; repeatable upgrades, rollbacks, backup/restore, monitoring, and disaster recovery.
- [ ] ECS/Fargate, EKS, and GKE deployment adapters; infrastructure-as-code, preflight checks, and cloud-specific permissions.
- [ ] Optional independently hosted Hostinger frontend with a secure cross-origin or same-origin proxy design.
- [ ] High availability, durable job execution, retries, queues, scaling, and operational SLOs.

## Identity and authorization

- [ ] Mandatory MFA policy, recovery-code regeneration, account recovery and tested break-glass access; password resets.
- [ ] Validate Entra with a real tenant; add generic OIDC/SAML federation, LDAP/Active Directory or on-premises federation, Entra session synchronization, and evaluate SCIM provisioning.
- [ ] Agent identities and scoped service principals; delegated user access and lifecycle management.
- [ ] Customer-defined roles and per-agent, per-tool, and per-resource access policies, including enforcement at the target system.
- [ ] Workload identities and a cloud secret manager or vetted self-hosted secrets system.

## Agents, integrations, and safety

- [ ] Validate Microsoft 365, SharePoint, Jira and Azure Blob connections against real tenants and accounts.
- [ ] MCP: interactive OAuth sign-in, legacy SSE transport, sandboxed local (stdio) servers, network isolation, and per-tool argument policies.
- [ ] Delegated (per-user) access to Microsoft 365 and other systems; automatic provisioning and rotation of connection credentials.
- [ ] Reading Office and PDF documents; larger documents through chunking and retrieval; non-default SharePoint libraries.
- [ ] Native CRM and accounting connectors where a vendor has no suitable MCP server; Jira Data Center; direct SMB access without a host mount.
- [ ] Write access to files and object storage with approval; attachments in email.
- [x] Schedules, event triggers, multi-step goals, memory, follow-through after approvals and agent-to-agent delegation (single worker, in-process).
- [ ] Durable, resumable workflows across restarts and multiple instances; approval notifications; semantic (vector) memory search.
- [ ] Stronger prompt-injection defenses, data classification and egress policies, approval by a second administrator, and external security testing.
- [ ] Grounding, citations, evaluation datasets, output quality signals, and human review; no claim that hallucinations can be detected perfectly.

## Models and financial controls

- [ ] Customer-configurable provider and model settings; Bedrock, Vertex AI, Azure-hosted models, and private Ollama, with capability validation.
- [ ] Model routing, approved fallback, regional restrictions, usage policies, and local-model hardware checks.
- [ ] Provider/team/project/per-run budgets, configurable alerts, thresholds, approval workflows, and access controls.
- [ ] Provider-specific pricing, invoice reconciliation, usage imports, forecasts, spend breakdowns, exports, and billing data provenance.
- [ ] Provider-side spend controls and reliable accounting for timeout, retries, cached tokens, and non-token charges.

## Audit, privacy, and reporting

- [ ] Append-only/tamper-resistant audit archive, SIEM export, access reviews, and searchable retention policies.
- [ ] OpenTelemetry metrics and traces, performance dashboard, alerting, cost and reliability indicators.
- [ ] Data retention and deletion, encryption at rest and in transit, configurable trace capture, redaction, and data residency controls.
- [ ] Privacy review, threat model, vulnerability management, penetration testing, and compliance evidence.
