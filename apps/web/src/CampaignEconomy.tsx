import { useEffect, useState, type FormEvent } from "react";
import { io } from "socket.io-client";
import { CampaignImageField, campaignImageUrl } from "./CampaignImageField";

type Currency = "cp" | "sp" | "ep" | "gp" | "pp";
type InventoryItem = {
  id: string;
  name: string;
  description: string;
  category: string;
  imageAssetId: string | null;
  imageUrl: string | null;
  quantity: number;
  createdAt: string;
};
type ShopItem = {
  id: string;
  name: string;
  description: string;
  category: string;
  imageAssetId: string | null;
  imageUrl: string | null;
  priceCp: number;
  enabled: boolean;
  createdAt: string;
};
type Transaction = {
  id: string;
  playerId: string;
  playerName: string;
  actorName: string;
  kind: string;
  amountCp: number;
  description: string;
  createdAt: string;
};
type PlayerEconomy = {
  playerId: string;
  playerName: string;
  balanceCp: number;
  inventory: InventoryItem[];
};
type EconomyState = {
  wallet: { balanceCp: number };
  inventory: InventoryItem[];
  players: PlayerEconomy[];
  shopItems: ShopItem[];
  transactions: Transaction[];
};
type Props = { campaignId: string; campaignName: string; isMaster: boolean };
type ApiError = { error?: string };

const currencyOptions: Array<{ value: Currency; label: string; copper: number }> = [
  { value: "cp", label: "PC · Cobre", copper: 1 },
  { value: "sp", label: "PP · Prata", copper: 10 },
  { value: "ep", label: "PE · Electrum", copper: 50 },
  { value: "gp", label: "PO · Ouro", copper: 100 },
  { value: "pp", label: "PL · Platina", copper: 1000 },
];

const categoryOptions = [
  ["equipment", "Equipamento"],
  ["weapon", "Arma"],
  ["armor", "Armadura"],
  ["consumable", "Consumível"],
  ["treasure", "Tesouro"],
  ["quest", "Item de missão"],
  ["other", "Outro"],
] as const;
const categoryLabels = Object.fromEntries(categoryOptions) as Record<string, string>;

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...init.headers },
  });
  const payload = await response.json().catch(() => ({})) as T & ApiError;
  if (!response.ok) throw new Error(payload.error || "Não foi possível concluir a operação.");
  return payload;
}

function formatCoins(copper: number): string {
  if (copper <= 0) return "0 PC";
  let remaining = Math.trunc(copper);
  const parts: string[] = [];
  for (const coin of [...currencyOptions].reverse()) {
    const count = Math.floor(remaining / coin.copper);
    if (count > 0) {
      parts.push(count.toLocaleString("pt-BR") + " " + (coin.value === "pp" ? "PL" : coin.value === "gp" ? "PO" : coin.value === "ep" ? "PE" : coin.value === "sp" ? "PP" : "PC"));
      remaining -= count * coin.copper;
    }
  }
  return parts.join(" · ");
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

function emptyState(): EconomyState {
  return { wallet: { balanceCp: 0 }, inventory: [], players: [], shopItems: [], transactions: [] };
}

export function CampaignEconomy({ campaignId, campaignName, isMaster }: Props) {
  const [data, setData] = useState<EconomyState>(emptyState);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [selectedPlayerId, setSelectedPlayerId] = useState("");
  const [walletOperation, setWalletOperation] = useState<"add" | "remove">("add");
  const [currency, setCurrency] = useState<Currency>("gp");
  const [currencyAmount, setCurrencyAmount] = useState("1");
  const [grantName, setGrantName] = useState("");
  const [grantDescription, setGrantDescription] = useState("");
  const [grantCategory, setGrantCategory] = useState("equipment");
  const [grantQuantity, setGrantQuantity] = useState("1");
  const [grantImageId, setGrantImageId] = useState<string | null>(null);
  const [shopName, setShopName] = useState("");
  const [shopDescription, setShopDescription] = useState("");
  const [shopCategory, setShopCategory] = useState("equipment");
  const [shopPriceGp, setShopPriceGp] = useState("1");
  const [shopImageId, setShopImageId] = useState<string | null>(null);
  const [purchaseQuantities, setPurchaseQuantities] = useState<Record<string, string>>({});

  async function refresh() {
    const response = await request<Record<string, unknown>>("/api/campaigns/" + campaignId + "/economy");
    if (isMaster) {
      setData({
        wallet: { balanceCp: 0 },
        inventory: [],
        players: Array.isArray(response.players) ? response.players as PlayerEconomy[] : [],
        shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
        transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
      });
    } else {
      setData({
        wallet: response.wallet as { balanceCp: number } || { balanceCp: 0 },
        inventory: Array.isArray(response.inventory) ? response.inventory as InventoryItem[] : [],
        players: [],
        shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
        transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
      });
    }
  }

  useEffect(() => {
    let active = true;
    setLoading(true);
    request<Record<string, unknown>>("/api/campaigns/" + campaignId + "/economy")
      .then((response) => {
        if (!active) return;
        if (isMaster) {
          setData({
            wallet: { balanceCp: 0 },
            inventory: [],
            players: Array.isArray(response.players) ? response.players as PlayerEconomy[] : [],
            shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
            transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
          });
        } else {
          setData({
            wallet: response.wallet as { balanceCp: number } || { balanceCp: 0 },
            inventory: Array.isArray(response.inventory) ? response.inventory as InventoryItem[] : [],
            players: [],
            shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
            transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
          });
        }
      })
      .catch((error: unknown) => setMessage(error instanceof Error ? error.message : "Não foi possível carregar a economia."))
      .finally(() => { if (active) setLoading(false); });

    const socket = io({ autoConnect: false });
    socket.on("campaign:economy:update", (payload: { campaignId: string }) => {
      if (payload?.campaignId === campaignId) {
        void request<Record<string, unknown>>("/api/campaigns/" + campaignId + "/economy")
          .then((response) => {
            if (!active) return;
            if (isMaster) {
              setData({
                wallet: { balanceCp: 0 }, inventory: [],
                players: Array.isArray(response.players) ? response.players as PlayerEconomy[] : [],
                shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
                transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
              });
            } else {
              setData({
                wallet: response.wallet as { balanceCp: number } || { balanceCp: 0 },
                inventory: Array.isArray(response.inventory) ? response.inventory as InventoryItem[] : [],
                players: [],
                shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
                transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
              });
            }
          })
          .catch(() => undefined);
      }
    });
    socket.connect();
    return () => { active = false; socket.disconnect(); };
  }, [campaignId, isMaster]);

  useEffect(() => {
    if (!selectedPlayerId && data.players.length > 0) setSelectedPlayerId(data.players[0].playerId);
    if (selectedPlayerId && data.players.length > 0 && !data.players.some((player) => player.playerId === selectedPlayerId)) {
      setSelectedPlayerId(data.players[0].playerId);
    }
  }, [data.players, selectedPlayerId]);

  async function perform(action: () => Promise<unknown>, successMessage: string) {
    setBusy(true);
    setMessage("");
    try {
      await action();
      await refresh();
      setMessage(successMessage);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível concluir a operação.");
    } finally {
      setBusy(false);
    }
  }

  function adjustWallet(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const amount = Number(currencyAmount);
    if (!selectedPlayerId || !Number.isInteger(amount) || amount <= 0) {
      setMessage("Selecione um jogador e informe uma quantidade válida de moedas.");
      return;
    }
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/players/" + selectedPlayerId + "/wallet", {
      method: "POST",
      body: JSON.stringify({ operation: walletOperation, currency, amount }),
    }), walletOperation === "add" ? "Moedas adicionadas à carteira." : "Moedas removidas da carteira.");
  }

  function grantItem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const quantity = Number(grantQuantity);
    if (!selectedPlayerId || !grantName.trim() || !Number.isInteger(quantity) || quantity <= 0) {
      setMessage("Informe o jogador, o nome do item e uma quantidade válida.");
      return;
    }
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/players/" + selectedPlayerId + "/inventory", {
      method: "POST",
      body: JSON.stringify({ name: grantName, description: grantDescription, category: grantCategory, quantity, imageAssetId: grantImageId }),
    }), "Item enviado para o inventário do jogador.");
    setGrantName("");
    setGrantDescription("");
    setGrantQuantity("1");
    setGrantImageId(null);
  }

  function createShopItem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const priceGp = Number(shopPriceGp);
    if (!shopName.trim() || !Number.isFinite(priceGp) || priceGp <= 0 || priceGp > 1000000) {
      setMessage("Informe o nome do item e um preço em PO maior que zero.");
      return;
    }
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/shop", {
      method: "POST",
      body: JSON.stringify({ name: shopName, description: shopDescription, category: shopCategory, priceGp, imageAssetId: shopImageId }),
    }), "Item adicionado à loja.");
    setShopName("");
    setShopDescription("");
    setShopPriceGp("1");
    setShopImageId(null);
  }

  function toggleShopItem(item: ShopItem) {
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/shop/" + item.id, {
      method: "PATCH",
      body: JSON.stringify({ enabled: !item.enabled }),
    }), item.enabled ? "Item ocultado da loja." : "Item disponibilizado na loja.");
  }

  function revokeItem(playerId: string, item: InventoryItem) {
    if (!window.confirm("Remover " + item.name + " do inventário?")) return;
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/players/" + playerId + "/inventory/" + item.id, {
      method: "DELETE",
    }), "Item removido do inventário.");
  }

  function purchase(item: ShopItem) {
    const quantity = Number(purchaseQuantities[item.id] || "1");
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 99) {
      setMessage("A quantidade precisa estar entre 1 e 99.");
      return;
    }
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/shop/" + item.id + "/purchase", {
      method: "POST",
      body: JSON.stringify({ quantity }),
    }), "Compra realizada! O item foi adicionado ao seu inventário.");
  }

  const selectedPlayer = data.players.find((player) => player.playerId === selectedPlayerId) ?? null;

  return (
    <section className="panel economy-panel">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">CAMPAIGN ECONOMY</p>
          <h2>Inventário & Economia</h2>
          <p className="notes-subtitle">{campaignName} · {isMaster ? "Controle de moedas, itens e disponibilidade da loja." : "Sua carteira, seus itens e a loja da campanha."}</p>
        </div>
        <span className="count-badge">{isMaster ? data.players.length : data.inventory.length}</span>
      </div>

      {message && <p className="operation-message economy-message" role="status">{message}</p>}
      {loading ? (
        <div className="empty-state compact-empty"><p>Carregando inventários e carteira…</p></div>
      ) : isMaster ? (
        <>
          <section className="economy-section">
            <div className="character-section-heading">
              <div><h3>Carteiras dos jogadores</h3><p>O Mestre é responsável por adicionar e remover moedas. Os jogadores acompanham o saldo em tempo real.</p></div>
            </div>
            {data.players.length === 0 ? (
              <div className="empty-state compact-empty"><strong>Nenhum jogador nesta campanha</strong><p>Convide jogadores para administrar as carteiras deles.</p></div>
            ) : (
              <div className="economy-player-grid">
                {data.players.map((player) => (
                  <article className="economy-player-card" key={player.playerId}>
                    <div className="economy-player-heading"><strong>{player.playerName}</strong><span>{formatCoins(player.balanceCp)}</span></div>
                    <p>{player.inventory.length} item(ns) no inventário</p>
                    <div className="economy-mini-inventory">
                      {player.inventory.length === 0 ? <span>Nenhum item</span> : player.inventory.map((item) => (
                        <span className="economy-mini-item" key={item.id} id={"source-inventory-" + item.id}>
                          {item.name} ×{item.quantity}
                          <button type="button" aria-label={"Remover " + item.name} title="Remover item" onClick={() => revokeItem(player.playerId, item)} disabled={busy}>×</button>
                        </span>
                      ))}
                    </div>
                  </article>
                ))}
              </div>
            )}

            {data.players.length > 0 && (
              <div className="economy-master-tools">
                <div className="economy-tools-column">
                  <h4>Administrar carteira</h4>
                  <form className="economy-form" onSubmit={adjustWallet}>
                    <label>Jogador<select value={selectedPlayerId} onChange={(event) => setSelectedPlayerId(event.target.value)} required>
                      {data.players.map((player) => <option key={player.playerId} value={player.playerId}>{player.playerName}</option>)}
                    </select></label>
                    <div className="economy-form-row">
                      <label>Operação<select value={walletOperation} onChange={(event) => setWalletOperation(event.target.value as "add" | "remove")}>
                        <option value="add">Adicionar</option><option value="remove">Remover</option>
                      </select></label>
                      <label>Moeda<select value={currency} onChange={(event) => setCurrency(event.target.value as Currency)}>
                        {currencyOptions.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                      </select></label>
                      <label>Quantidade<input type="number" min="1" max="99999999" step="1" value={currencyAmount} onChange={(event) => setCurrencyAmount(event.target.value)} required /></label>
                    </div>
                    <button className="primary-button" type="submit" disabled={busy || !selectedPlayerId}>Atualizar carteira</button>
                    {selectedPlayer && <p className="help-text">Saldo atual de {selectedPlayer.playerName}: {formatCoins(selectedPlayer.balanceCp)}</p>}
                  </form>
                </div>

                <div className="economy-tools-column">
                  <h4>Enviar item para o jogador</h4>
                  <form className="economy-form" onSubmit={grantItem}>
                    <label>Nome do item<input value={grantName} onChange={(event) => setGrantName(event.target.value)} maxLength={100} placeholder="Ex.: Poção de cura" required /></label>
                    <div className="economy-form-row">
                      <label>Categoria<select value={grantCategory} onChange={(event) => setGrantCategory(event.target.value)}>
                        {categoryOptions.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
                      </select></label>
                      <label>Quantidade<input type="number" min="1" max="9999" value={grantQuantity} onChange={(event) => setGrantQuantity(event.target.value)} required /></label>
                    </div>
                    <label>Descrição (opcional)<textarea rows={2} value={grantDescription} onChange={(event) => setGrantDescription(event.target.value)} maxLength={1000} placeholder="Detalhes ou observações do item" /></label>
                    <CampaignImageField campaignId={campaignId} imageId={grantImageId} onChange={setGrantImageId} label="Imagem do item" />
                    <button className="primary-button" type="submit" disabled={busy || !selectedPlayerId}>Enviar item</button>
                  </form>
                </div>
              </div>
            )}
          </section>

          <section className="economy-section">
            <div className="character-section-heading"><div><h3>Catálogo da loja</h3><p>Crie itens e escolha quando eles estarão disponíveis para compra.</p></div></div>
            <form className="economy-shop-create" onSubmit={createShopItem}>
              <label>Nome<input value={shopName} onChange={(event) => setShopName(event.target.value)} maxLength={100} placeholder="Nome do item" required /></label>
              <label>Categoria<select value={shopCategory} onChange={(event) => setShopCategory(event.target.value)}>{categoryOptions.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
              <label>Preço (PO)<input type="number" min="0.01" max="1000000" step="0.01" value={shopPriceGp} onChange={(event) => setShopPriceGp(event.target.value)} required /></label>
              <label className="economy-description-field">Descrição<textarea rows={2} value={shopDescription} onChange={(event) => setShopDescription(event.target.value)} maxLength={1000} placeholder="Descrição do item" /></label>
              <CampaignImageField campaignId={campaignId} imageId={shopImageId} onChange={setShopImageId} label="Imagem do item" />
              <button className="primary-button" type="submit" disabled={busy}>Adicionar à loja</button>
            </form>
            <div className="economy-shop-list">
              {data.shopItems.length === 0 ? <div className="empty-state compact-empty"><strong>Loja vazia</strong><p>Cadastre os primeiros itens para disponibilizá-los aos jogadores.</p></div> :
                data.shopItems.map((item) => (
                  <article className="economy-shop-card" key={item.id} id={"source-shop-" + item.id}>
                    {item.imageAssetId && <img className="economy-item-image" src={campaignImageUrl(campaignId, item.imageAssetId) ?? undefined} alt={item.name} />}
                    <div><strong>{item.name}</strong><span>{categoryLabels[item.category] || "Outro"} · {(item.priceCp / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} PO</span>{item.description && <p>{item.description}</p>}</div>
                    <div className="economy-shop-actions">
                      <span className={item.enabled ? "economy-availability available" : "economy-availability"}>{item.enabled ? "Disponível" : "Indisponível"}</span>
                      <button className="secondary-button compact-button" type="button" onClick={() => toggleShopItem(item)} disabled={busy}>{item.enabled ? "Ocultar" : "Disponibilizar"}</button>
                    </div>
                  </article>
                ))}
            </div>
          </section>
        </>
      ) : (
        <>
          <section className="economy-section">
            <div className="character-section-heading"><div><h3>Sua carteira</h3><p>O saldo é administrado pelo Mestre e atualizado automaticamente.</p></div></div>
            <div className="economy-wallet">
              <span>Saldo disponível</span>
              <strong>{formatCoins(data.wallet.balanceCp)}</strong>
              <small>{data.wallet.balanceCp.toLocaleString("pt-BR")} moedas de cobre em valor equivalente</small>
            </div>
          </section>

          <section className="economy-section">
            <div className="character-section-heading"><div><h3>Meu inventário</h3><p>Itens recebidos do Mestre ou comprados na loja.</p></div><span className="count-badge">{data.inventory.length}</span></div>
            {data.inventory.length === 0 ? <div className="empty-state compact-empty"><strong>Seu inventário está vazio</strong><p>O Mestre pode enviar itens ou você pode comprar na loja da campanha.</p></div> :
              <div className="economy-inventory-list">
                {data.inventory.map((item) => (
                  <article className="economy-inventory-card" key={item.id} id={"source-inventory-" + item.id}>
                    {item.imageAssetId && <img className="economy-item-image" src={campaignImageUrl(campaignId, item.imageAssetId) ?? undefined} alt={item.name} />}
                    <div><strong>{item.name}</strong><span>{categoryLabels[item.category] || "Outro"} · Quantidade: {item.quantity}</span>{item.description && <p>{item.description}</p>}</div>
                  </article>
                ))}
              </div>}
          </section>

          <section className="economy-section">
            <div className="character-section-heading"><div><h3>Loja da campanha</h3><p>As compras são confirmadas pelo servidor. O valor é debitado da sua carteira.</p></div></div>
            {data.shopItems.length === 0 ? <div className="empty-state compact-empty"><strong>Nenhum item à venda</strong><p>O Mestre ainda não disponibilizou itens na loja.</p></div> :
              <div className="economy-shop-grid">
                {data.shopItems.map((item) => (
                  <article className="economy-shop-card" key={item.id} id={"source-shop-" + item.id}>
                    {item.imageAssetId && <img className="economy-item-image" src={campaignImageUrl(campaignId, item.imageAssetId) ?? undefined} alt={item.name} />}
                    <div><strong>{item.name}</strong><span>{categoryLabels[item.category] || "Outro"} · {(item.priceCp / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} PO</span>{item.description && <p>{item.description}</p>}</div>
                    <div className="economy-shop-buy">
                      <label>Quantidade<input type="number" min="1" max="99" value={purchaseQuantities[item.id] || "1"} onChange={(event) => setPurchaseQuantities((current) => ({ ...current, [item.id]: event.target.value }))} /></label>
                      <button className="primary-button" type="button" onClick={() => purchase(item)} disabled={busy}>Comprar</button>
                    </div>
                  </article>
                ))}
              </div>}
          </section>
        </>
      )}

      <section className="economy-section">
        <div className="character-section-heading"><div><h3>Histórico de transações</h3><p>Registro das alterações de saldo, compras e itens enviados ou removidos.</p></div></div>
        {data.transactions.length === 0 ? <div className="empty-state compact-empty"><strong>Nenhuma transação registrada</strong><p>As próximas movimentações aparecerão aqui.</p></div> :
          <div className="economy-history">
            {data.transactions.map((transaction) => (
              <article className="economy-history-row" key={transaction.id}>
                <div><strong>{transaction.description}</strong><span>{isMaster ? transaction.playerName + " · " : ""}{transaction.actorName} · {formatDate(transaction.createdAt)}</span></div>
                <strong className={transaction.amountCp > 0 ? "economy-credit" : transaction.amountCp < 0 ? "economy-debit" : ""}>
                  {transaction.amountCp > 0 ? "+ " : transaction.amountCp < 0 ? "− " : ""}{transaction.amountCp === 0 ? "Item" : formatCoins(Math.abs(transaction.amountCp))}
                </strong>
              </article>
            ))}
          </div>}
      </section>
    </section>
  );
}
