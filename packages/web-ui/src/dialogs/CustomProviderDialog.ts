import { i18n } from "@mariozechner/mini-lit";
import { Button } from "@mariozechner/mini-lit/dist/Button.js";
import { DialogBase } from "@mariozechner/mini-lit/dist/DialogBase.js";
import { Input } from "@mariozechner/mini-lit/dist/Input.js";
import { Label } from "@mariozechner/mini-lit/dist/Label.js";
import { Select } from "@mariozechner/mini-lit/dist/Select.js";
import type { Model } from "@mariozechner/pi-ai";
import { html, type TemplateResult } from "lit";
import { state } from "lit/decorators.js";
import { getAppStorage } from "../storage/app-storage.js";
import type { CustomProvider, CustomProviderType } from "../storage/stores/custom-providers-store.js";
import { discoverModels } from "../utils/model-discovery.js";

/**
 * Try to extract per-1M-token pricing from a raw /models list item.
 * Handles OpenRouter (pricing.prompt/completion, per-token) and
 * Together AI (pricing.input/output, per-1M). Falls back to -1
 * (displayed as "—") when pricing is not present. -1 survives
 * JSON/IndexedDB round-trips unlike NaN.
 */
function parseEndpointCost(item: Record<string, any>): {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
} {
	const p = item.pricing;
	if (p && typeof p === "object") {
		// OpenRouter: values are per-token strings, multiply by 1M for $/M
		if (p.prompt !== undefined || p.completion !== undefined) {
			const input = parseFloat(p.prompt ?? "0") * 1_000_000;
			const output = parseFloat(p.completion ?? "0") * 1_000_000;
			if (!Number.isNaN(input) && !Number.isNaN(output)) {
				return { input, output, cacheRead: 0, cacheWrite: 0 };
			}
		}
		// Together AI: values are already $/M
		if (p.input !== undefined || p.output !== undefined) {
			const input = parseFloat(p.input ?? "0");
			const output = parseFloat(p.output ?? "0");
			if (!Number.isNaN(input) && !Number.isNaN(output)) {
				return { input, output, cacheRead: 0, cacheWrite: 0 };
			}
		}
	}
	return { input: -1, output: -1, cacheRead: -1, cacheWrite: -1 };
}

export class CustomProviderDialog extends DialogBase {
	private provider?: CustomProvider;
	private initialType?: CustomProviderType;
	private onSaveCallback?: () => void;

	@state() private name = "";
	@state() private type: CustomProviderType = "openai-completions";
	@state() private baseUrl = "";
	@state() private apiKey = "";
	@state() private testing = false;
	@state() private testError = "";
	@state() private testSuccess = "";
	@state() private discoveredModels: Model<any>[] = [];
	@state() private newModelId = "";

	protected modalWidth = "min(800px, 90vw)";
	protected modalHeight = "min(700px, 90vh)";

	static async open(
		provider: CustomProvider | undefined,
		initialType: CustomProviderType | undefined,
		onSave?: () => void,
	) {
		const dialog = new CustomProviderDialog();
		dialog.provider = provider;
		dialog.initialType = initialType;
		dialog.onSaveCallback = onSave;
		document.body.appendChild(dialog);
		dialog.initializeFromProvider();
		dialog.open();
		dialog.requestUpdate();
	}

	private initializeFromProvider() {
		if (this.provider) {
			this.name = this.provider.name;
			this.type = this.provider.type;
			this.baseUrl = this.provider.baseUrl;
			this.apiKey = this.provider.apiKey || "";
			this.discoveredModels = this.provider.models || [];
		} else {
			this.name = "";
			this.type = this.initialType || "openai-completions";
			this.baseUrl = "";
			this.updateDefaultBaseUrl();
			this.apiKey = "";
			this.discoveredModels = [];
		}
		this.testError = "";
		this.testSuccess = "";
		this.testing = false;
		this.newModelId = "";
	}

	private updateDefaultBaseUrl() {
		if (this.baseUrl) return;

		const defaults: Record<string, string> = {
			ollama: "http://localhost:11434",
			"llama.cpp": "http://localhost:8080",
			vllm: "http://localhost:8000",
			lmstudio: "http://localhost:1234",
			"openai-completions": "",
			"openai-responses": "",
			"anthropic-messages": "",
		};

		this.baseUrl = defaults[this.type] || "";
	}

	private isAutoDiscoveryType(): boolean {
		return this.type === "ollama" || this.type === "llama.cpp" || this.type === "vllm" || this.type === "lmstudio";
	}

	private async testConnection() {
		if (this.isAutoDiscoveryType()) {
			await this.testAutoDiscovery();
		} else {
			await this.testManualConnection();
		}
	}

	private async testAutoDiscovery() {
		this.testing = true;
		this.testError = "";
		this.testSuccess = "";
		this.discoveredModels = [];

		try {
			const models = await discoverModels(
				this.type as "ollama" | "llama.cpp" | "vllm" | "lmstudio",
				this.baseUrl,
				this.apiKey || undefined,
			);

			this.discoveredModels = models.map((model) => ({
				...model,
				provider: this.name || this.type,
			}));

			this.testSuccess = `Connected — ${this.discoveredModels.length} models discovered`;
		} catch (error) {
			this.testError = error instanceof Error ? error.message : String(error);
			this.discoveredModels = [];
		} finally {
			this.testing = false;
			this.requestUpdate();
		}
	}

	private async testManualConnection() {
		this.testing = true;
		this.testError = "";
		this.testSuccess = "";

		try {
			const headers: Record<string, string> = { "Content-Type": "application/json" };
			if (this.apiKey) {
				headers.Authorization = `Bearer ${this.apiKey}`;
			}
			const response = await fetch(`${this.baseUrl}/models`, { headers });
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}
			const data = await response.json();
			const rawList: Array<Record<string, any>> = Array.isArray(data.data)
				? data.data
				: Array.isArray(data.models)
					? data.models
					: [];
			const imported = rawList
				.filter((item) => {
					return typeof item.id === "string" && item.id.length > 0;
				})
				.map(
					(item): Model<any> => ({
						id: item.id,
						name: item.id.includes("/") ? item.id.split("/").pop()! : item.id,
						api: this.type as any,
						provider: this.name || "custom",
						baseUrl: this.baseUrl,
						reasoning: false,
						input: ["text"],
						cost: parseEndpointCost(item),
						contextWindow: 131072,
						maxTokens: 4096,
					}),
				);
			if (imported.length > 0) {
				this.discoveredModels = imported;
			}
			const pricedCount = imported.filter((m) => {
				return m.cost.input >= 0;
			}).length;
			const count = rawList.length || "?";
			this.testSuccess =
				pricedCount > 0
					? `Connected: ${count} model(s) imported, ${pricedCount} with pricing`
					: `Connected: ${count} model(s) imported (pricing unavailable for this endpoint)`;
		} catch (error) {
			this.testError = error instanceof Error ? error.message : String(error);
		} finally {
			this.testing = false;
			this.requestUpdate();
		}
	}

	private addManualModel() {
		const id = this.newModelId.trim();
		if (!id) return;
		if (
			this.discoveredModels.some((m) => {
				return m.id === id;
			})
		)
			return;
		const model: Model<any> = {
			id,
			name: id.includes("/") ? id.split("/").pop()! : id,
			api: this.type as any,
			provider: this.name || "custom",
			baseUrl: this.baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: -1, output: -1, cacheRead: -1, cacheWrite: -1 },
			contextWindow: 131072,
			maxTokens: 4096,
		};
		this.discoveredModels = [...this.discoveredModels, model];
		this.newModelId = "";
		this.requestUpdate();
	}

	private removeManualModel(modelId: string) {
		this.discoveredModels = this.discoveredModels.filter((m) => {
			return m.id !== modelId;
		});
		this.requestUpdate();
	}

	private async save() {
		if (!this.name || !this.baseUrl) {
			alert(i18n("Please fill in all required fields"));
			return;
		}

		try {
			const storage = getAppStorage();

			const provider: CustomProvider = {
				id: this.provider?.id || crypto.randomUUID(),
				name: this.name,
				type: this.type,
				baseUrl: this.baseUrl,
				apiKey: this.apiKey || undefined,
				models: this.isAutoDiscoveryType() ? undefined : this.discoveredModels,
			};

			await storage.customProviders.set(provider);

			if (this.onSaveCallback) {
				this.onSaveCallback();
			}
			this.close();
		} catch (error) {
			console.error("Failed to save provider:", error);
			alert(i18n("Failed to save provider"));
		}
	}

	private renderManualModelsSection(): TemplateResult {
		return html`
			<div class="flex flex-col gap-3">
				${Label({ children: "Models" })}
				<p class="text-xs text-muted-foreground -mt-1">
					Enter the model IDs you want to use (e.g.
					<span class="font-mono">nvidia/llama-3.1-nemotron-70b-instruct</span>).
				</p>

				<div class="flex gap-2">
					${Input({
						value: this.newModelId,
						placeholder: "Model ID",
						onInput: (e: Event) => {
							this.newModelId = (e.target as HTMLInputElement).value;
							this.requestUpdate();
						},
						onKeyDown: (e: KeyboardEvent) => {
							if (e.key === "Enter") {
								this.addManualModel();
							}
						},
					})}
					${Button({
						variant: "outline",
						size: "sm",
						disabled: !this.newModelId.trim(),
						onClick: () => {
							this.addManualModel();
						},
						children: "Add",
					})}
				</div>

				${
					this.discoveredModels.length > 0
						? html`
								<div class="flex flex-col gap-1 mt-1">
									${this.discoveredModels.map(
										(model) => html`
											<div class="flex items-center justify-between px-3 py-2 rounded-md bg-muted/50 text-sm">
												<span class="font-mono text-xs text-foreground truncate flex-1">${model.id}</span>
												${Button({
													variant: "ghost",
													size: "sm",
													onClick: () => {
														this.removeManualModel(model.id);
													},
													children: "✕",
												})}
											</div>
										`,
									)}
								</div>
							`
						: html`
								<div class="text-xs text-muted-foreground py-2 text-center">
									No models added yet.
								</div>
							`
				}

				<div class="flex gap-2 mt-1">
					${Button({
						onClick: () => {
							this.testConnection();
						},
						variant: "outline",
						disabled: this.testing || !this.baseUrl,
						children: this.testing ? i18n("Testing...") : i18n("Test Connection"),
					})}
				</div>

				${this.testSuccess ? html`<div class="text-sm text-green-600 dark:text-green-400">${this.testSuccess}</div>` : ""}
				${this.testError ? html`<div class="text-sm text-destructive">${this.testError}</div>` : ""}
			</div>
		`;
	}

	protected override renderContent(): TemplateResult {
		const providerTypes = [
			{ value: "ollama", label: "Ollama (auto-discovery)" },
			{ value: "llama.cpp", label: "llama.cpp (auto-discovery)" },
			{ value: "vllm", label: "vLLM (auto-discovery)" },
			{ value: "lmstudio", label: "LM Studio (auto-discovery)" },
			{ value: "openai-completions", label: "OpenAI Completions Compatible" },
			{ value: "openai-responses", label: "OpenAI Responses Compatible" },
			{ value: "anthropic-messages", label: "Anthropic Messages Compatible" },
		];

		return html`
			<div class="flex flex-col h-full overflow-hidden">
				<div class="p-6 flex-shrink-0 border-b border-border">
					<h2 class="text-lg font-semibold text-foreground">
						${this.provider ? i18n("Edit Provider") : i18n("Add Provider")}
					</h2>
				</div>

				<div class="flex-1 overflow-y-auto p-6">
					<div class="flex flex-col gap-4">
						<div class="flex flex-col gap-2">
							${Label({ htmlFor: "provider-name", children: i18n("Provider Name") })}
							${Input({
								value: this.name,
								placeholder: "e.g., NVIDIA NIM",
								onInput: (e: Event) => {
									this.name = (e.target as HTMLInputElement).value;
									this.requestUpdate();
								},
							})}
						</div>

						<div class="flex flex-col gap-2">
							${Label({ htmlFor: "provider-type", children: i18n("Provider Type") })}
							${Select({
								value: this.type,
								options: providerTypes.map((pt) => ({
									value: pt.value,
									label: pt.label,
								})),
								onChange: (value: string) => {
									this.type = value as CustomProviderType;
									this.baseUrl = "";
									this.discoveredModels = [];
									this.testError = "";
									this.testSuccess = "";
									this.updateDefaultBaseUrl();
									this.requestUpdate();
								},
								width: "100%",
							})}
						</div>

						<div class="flex flex-col gap-2">
							${Label({ htmlFor: "base-url", children: i18n("Base URL") })}
							${Input({
								value: this.baseUrl,
								placeholder: "e.g., https://integrate.api.nvidia.com/v1",
								onInput: (e: Event) => {
									this.baseUrl = (e.target as HTMLInputElement).value;
									this.requestUpdate();
								},
							})}
						</div>

						<div class="flex flex-col gap-2">
							${Label({ htmlFor: "api-key", children: i18n("API Key (Optional)") })}
							${Input({
								type: "password",
								value: this.apiKey,
								placeholder: i18n("Leave empty if not required"),
								onInput: (e: Event) => {
									this.apiKey = (e.target as HTMLInputElement).value;
									this.requestUpdate();
								},
							})}
						</div>

						${
							this.isAutoDiscoveryType()
								? html`
									<div class="flex flex-col gap-2">
										${Button({
											onClick: () => {
												this.testConnection();
											},
											variant: "outline",
											disabled: this.testing || !this.baseUrl,
											children: this.testing ? i18n("Testing...") : i18n("Test Connection"),
										})}
										${this.testSuccess ? html`<div class="text-sm text-green-600 dark:text-green-400">${this.testSuccess}</div>` : ""}
										${this.testError ? html`<div class="text-sm text-destructive">${this.testError}</div>` : ""}
										${
											this.discoveredModels.length > 0
												? html`
													<div class="text-sm text-muted-foreground">
														${i18n("Discovered")} ${this.discoveredModels.length} ${i18n("models")}:
														<ul class="list-disc list-inside mt-2">
															${this.discoveredModels.slice(0, 5).map((model) => html`<li>${model.name}</li>`)}
															${
																this.discoveredModels.length > 5
																	? html`<li>...${i18n("and")} ${this.discoveredModels.length - 5} ${i18n("more")}</li>`
																	: ""
															}
														</ul>
													</div>
												`
												: ""
										}
									</div>
								`
								: this.renderManualModelsSection()
						}
					</div>
				</div>

				<div class="p-6 flex-shrink-0 border-t border-border flex justify-end gap-2">
					${Button({
						onClick: () => {
							this.close();
						},
						variant: "ghost",
						children: i18n("Cancel"),
					})}
					${Button({
						onClick: () => {
							this.save();
						},
						variant: "default",
						disabled: !this.name || !this.baseUrl,
						children: i18n("Save"),
					})}
				</div>
			</div>
		`;
	}
}

customElements.define("custom-provider-dialog", CustomProviderDialog);
