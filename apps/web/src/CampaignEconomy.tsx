import { Sigil } from "./Sigil";
import { useEffect, useState, type FormEvent } from "react";
import { campaignSocket } from "./realtime";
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
  equipmentSlot: string | null;
  saleCp:number;traits:string;weightKg: number;
  effectType: string;
  effectValue: number;
  effectDurationSeconds: number;
  createdAt: string;
};
type ShopItem = {
  stock:number|null;
  id: string;
  name: string;
  description: string;
  category: string;
  imageAssetId: string | null;
  imageUrl: string | null;
  priceCp: number;
  saleCp:number;traits:string;weightKg: number;
  enabled: boolean;
  storeId: string | null;
  storeName: string | null;
  storeRegion: string | null;
  storeEnabled: boolean;
  createdAt: string;
};
type CatalogItem = {
  id: string;
  name: string;
  description: string;
  category: string;
  inventoryImageAssetId: string | null;
  inventoryImageUrl: string | null;
  mapImageAssetId: string | null;
  mapImageUrl: string | null;
  saleCp:number;traits:string;weightKg: number;
  effectType: string;
  effectValue: number;
  effectDurationSeconds: number;
  createdAt: string;
  updatedAt: string;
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
type CarryingSummary = { inventoryWeightKg: number; coinWeightKg: number; totalWeightKg: number; capacityKg: number; overloaded: boolean; movementFactor: number };
type ActiveEffect = { id: string; effectType: string; name: string; value: number; expiresAt: string; remainingSeconds: number };
type PlayerEconomy = {
  playerId: string;
  playerName: string;
  balanceCp: number;
  inventory: InventoryItem[];
  carrying: CarryingSummary;
  activeEffects: ActiveEffect[];
};
type EconomyState = {
  currentPlayerId: string;
  wallet: { balanceCp: number };
  inventory: InventoryItem[];
  players: PlayerEconomy[];
  shopItems: ShopItem[];
  catalogItems: CatalogItem[];
  transactions: Transaction[];
  stores: Store[];
  carrying: CarryingSummary | null;
  activeEffects: ActiveEffect[];
};
type Store = {art:string|null;keeper?:{name:string;portrait:string|null};map?:{name:string}; id: string; name: string; region: string; enabled: boolean; createdAt: string; updatedAt: string };
type Props = { selectedPlayerId:string; setSelectedPlayerId:(id:string)=>void; focusId:string; view:string; campaignId: string; campaignName: string; isMaster: boolean };
type ApiError = { error?: string };

const currencyOptions: Array<{ value: Currency; label: string; copper: number }> = [
  { value: "cp", label: "PC · Cobre", copper: 1 },
  { value: "sp", label: "PP · Prata", copper: 10 },
  { value: "ep", label: "PE · Electrum", copper: 50 },
  { value: "gp", label: "PO · Ouro", copper: 100 },
  { value: "pp", label: "PL · Platina", copper: 1000 },
];

const equipmentSlots = [["head", "Cabeça"], ["body", "Peitoral"], ["hands", "Mãos"], ["feet", "Pés"], ["main_hand", "Mão principal"], ["off_hand", "Mão secundária"], ["accessory", "Acessório"]] as const;
const categoryOptions = [
  ["equipment", "Equipamento"],
  ["weapon", "Arma"],
  ["armor", "Armadura"],
  ["consumable", "Consumível"],
  ["treasure", "Tesouro"],
  ["quest", "Item de missão"],
  ["thrown", "Arremessável"],
  ["other", "Outro"],
] as const;
const categoryLabels = Object.fromEntries(categoryOptions) as Record<string, string>;
const effectOptions = [
  ["none", "Sem efeito"],
  ["heal", "Cura imediata"],
  ["strength", "Força"],
  ["speed", "Velocidade · +casas"],
  ["celerity", "Celeridade · +% movimento"],
] as const;
const effectLabels = Object.fromEntries(effectOptions) as Record<string, string>;
function formatWeight(value: number) {
  return (Math.round(value * 1000) / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 3 }) + " kg";
}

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
  return { currentPlayerId: "", wallet: { balanceCp: 0 }, inventory: [], players: [], shopItems: [], catalogItems: [], transactions: [], stores: [], carrying: null, activeEffects: [] };
}

export function CampaignEconomy({selectedPlayerId,setSelectedPlayerId,view,focusId,campaignId, campaignName, isMaster }: Props) {
  const [data, setData] = useState<EconomyState>(emptyState);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [tool,setTool]=useState<"wallet"|"grant">("wallet");
  const [search,setSearch]=useState("");
  const [catalogOpen,setCatalogOpen]=useState(false);
  const [walletOperation, setWalletOperation] = useState<"add" | "remove">("add");
  const [currency, setCurrency] = useState<Currency>("gp");
  const [currencyAmount, setCurrencyAmount] = useState("1");
  const [grantName, setGrantName] = useState("");
  const [grantDescription, setGrantDescription] = useState("");
  const [grantCategory, setGrantCategory] = useState("equipment");
  const [grantQuantity, setGrantQuantity] = useState("1");
  const [grantImageId, setGrantImageId] = useState<string | null>(null);
  const [grantWeightKg, setGrantWeightKg] = useState("0");
  const [shopName, setShopName] = useState("");
  const [shopDescription, setShopDescription] = useState("");
  const [shopCategory, setShopCategory] = useState("equipment");
  const [shopPriceGp, setShopPriceGp] = useState("1");
  const [shopImageId, setShopImageId] = useState<string | null>(null);
  const [shopWeightKg, setShopWeightKg] = useState("0");
  const [purchaseQuantities, setPurchaseQuantities] = useState<Record<string, string>>({});
  const [storeName, setStoreName] = useState("");
  const [storeRegion, setStoreRegion] = useState("");
  const [selectedStoreId, setSelectedStoreId] = useState(view==="economy"?focusId:"");
  const [sale,setSale]=useState("0");
  const [traits,setTraits]=useState("");
  const [pending,setPending]=useState(view==="catalog"?focusId:"");
  useEffect(()=>{
    const match=data.catalogItems.find(item=>item.id===pending);
    if(match){editCatalogItem(match);setPending("")}
  },[pending,data.catalogItems]);
  const metadata={saleCp:Math.round(Number(sale)*100),traits};
  const fields=<><label>Valor de venda (PO)<input type="number" min="0" max="1000000" step="0.01" value={sale} onChange={e=>setSale(e.target.value)}/></label>
    <label>Atributos e bônus<textarea value={traits} maxLength={1500} placeholder="Ex. +2 em percepção, visão no escuro" onChange={e=>setTraits(e.target.value)}/></label></>;
  const offers=data.shopItems.filter(i=>(i.storeId||"")===selectedStoreId);
  function sign(store:Store){
    return <div className="shop-sign">
      {store.art&&<img src={campaignImageUrl(campaignId,store.art)??""} alt={store.name}/>}
      {store.keeper&&<span>{store.keeper.portrait&&<img src={campaignImageUrl(campaignId,store.keeper.portrait)??""} alt=""/>}{store.keeper.name}</span>}
      {store.map&&<small>{store.map.name}</small>}
    </div>
  }
  const [selectedInventoryItemId, setSelectedInventoryItemId] = useState("");
  const [catalogName, setCatalogName] = useState("");
  const [catalogDescription, setCatalogDescription] = useState("");
  const [catalogCategory, setCatalogCategory] = useState("other");
  const [catalogInventoryImageId, setCatalogInventoryImageId] = useState<string | null>(null);
  const [catalogMapImageId, setCatalogMapImageId] = useState<string | null>(null);
  const [catalogWeightKg, setCatalogWeightKg] = useState("0");
  const [catalogEffectType, setCatalogEffectType] = useState("none");
  const [catalogEffectValue, setCatalogEffectValue] = useState("10");
  const [catalogEffectDurationMinutes, setCatalogEffectDurationMinutes] = useState("10");
  const [catalogEditingId, setCatalogEditingId] = useState<string | null>(null);
  const [catalogSendQuantity, setCatalogSendQuantity] = useState("1");

  async function refresh() {
    const response = await request<Record<string, unknown>>("/api/campaigns/" + campaignId + "/economy");
    if (isMaster) {
      setData({
        currentPlayerId: "",
        wallet: { balanceCp: 0 },
        inventory: [],
        players: Array.isArray(response.players) ? response.players as PlayerEconomy[] : [],
        shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
        catalogItems: Array.isArray(response.catalogItems) ? response.catalogItems as CatalogItem[] : [],
        transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
        stores: Array.isArray(response.stores) ? response.stores as Store[] : [],
        carrying: null,
        activeEffects: [],
      });
    } else {
      setData({
        currentPlayerId: typeof response.currentPlayerId === "string" ? response.currentPlayerId : "",
        wallet: response.wallet as { balanceCp: number } || { balanceCp: 0 },
        inventory: Array.isArray(response.inventory) ? response.inventory as InventoryItem[] : [],
        players: [],
        shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
        catalogItems: [],
        transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
        stores: Array.isArray(response.stores) ? response.stores as Store[] : [],
        carrying: response.carrying as CarryingSummary | null ?? null,
        activeEffects: Array.isArray(response.activeEffects) ? response.activeEffects as ActiveEffect[] : [],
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
            currentPlayerId: "",
            wallet: { balanceCp: 0 },
            inventory: [],
            players: Array.isArray(response.players) ? response.players as PlayerEconomy[] : [],
            shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
            catalogItems: Array.isArray(response.catalogItems) ? response.catalogItems as CatalogItem[] : [],
            transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
            stores: Array.isArray(response.stores) ? response.stores as Store[] : [],
            carrying: null,
            activeEffects: [],
          });
        } else {
          setData({
            currentPlayerId: typeof response.currentPlayerId === "string" ? response.currentPlayerId : "",
            wallet: response.wallet as { balanceCp: number } || { balanceCp: 0 },
            inventory: Array.isArray(response.inventory) ? response.inventory as InventoryItem[] : [],
            players: [],
            shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
            catalogItems: [],
            transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
            stores: Array.isArray(response.stores) ? response.stores as Store[] : [],
            carrying: response.carrying as CarryingSummary | null ?? null,
            activeEffects: Array.isArray(response.activeEffects) ? response.activeEffects as ActiveEffect[] : [],
          });
        }
      })
      .catch((error: unknown) => setMessage(error instanceof Error ? error.message : "Não foi possível carregar a economia."))
      .finally(() => { if (active) setLoading(false); });

    const handleEconomyUpdate = (payload: { campaignId: string }) => {
      if (payload?.campaignId === campaignId) {
        void request<Record<string, unknown>>("/api/campaigns/" + campaignId + "/economy")
          .then((response) => {
            if (!active) return;
            if (isMaster) {
              setData({
                currentPlayerId: "",
                wallet: { balanceCp: 0 }, inventory: [],
                players: Array.isArray(response.players) ? response.players as PlayerEconomy[] : [],
                shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
                catalogItems: Array.isArray(response.catalogItems) ? response.catalogItems as CatalogItem[] : [],
                transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
                stores: Array.isArray(response.stores) ? response.stores as Store[] : [],
                carrying: null,
                activeEffects: [],
              });
            } else {
              setData({
                currentPlayerId: typeof response.currentPlayerId === "string" ? response.currentPlayerId : "",
                wallet: response.wallet as { balanceCp: number } || { balanceCp: 0 },
                inventory: Array.isArray(response.inventory) ? response.inventory as InventoryItem[] : [],
                players: [],
                shopItems: Array.isArray(response.shopItems) ? response.shopItems as ShopItem[] : [],
                catalogItems: [],
                transactions: Array.isArray(response.transactions) ? response.transactions as Transaction[] : [],
                stores: Array.isArray(response.stores) ? response.stores as Store[] : [],
                carrying: response.carrying as CarryingSummary | null ?? null,
                activeEffects: Array.isArray(response.activeEffects) ? response.activeEffects as ActiveEffect[] : [],
              });
            }
          })
          .catch(() => undefined);
      }
    };
    campaignSocket.on("campaign:npcs:update",handleEconomyUpdate);
    campaignSocket.on("campaign:economy:update", handleEconomyUpdate);
    return () => { active = false; campaignSocket.off("campaign:npcs:update",handleEconomyUpdate); campaignSocket.off("campaign:economy:update", handleEconomyUpdate); };
  }, [campaignId, isMaster]);

  useEffect(() => {
    if (!selectedPlayerId && data.players.length > 0) setSelectedPlayerId(data.players[0].playerId);
    if (selectedPlayerId && data.players.length > 0 && !data.players.some((player) => player.playerId === selectedPlayerId)) {
      setSelectedPlayerId(data.players[0].playerId);
    }
  }, [data.players, selectedPlayerId]);

  useEffect(() => {
    if(loading)return;
    if (!selectedStoreId && !data.shopItems.some(i=>!i.storeId) && data.stores.length > 0) setSelectedStoreId(data.stores[0].id);
    if (selectedStoreId && data.stores.length > 0 && !data.stores.some((store) => store.id === selectedStoreId)) setSelectedStoreId(data.stores[0].id);
    if(selectedStoreId&&!data.stores.length)setSelectedStoreId("");
  }, [loading,data.stores, selectedStoreId,data.shopItems]);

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
      body: JSON.stringify({ name: grantName, description: grantDescription, category: grantCategory, quantity, imageAssetId: grantImageId, ...metadata,weightKg: Number(grantWeightKg) }),
    }), "Item enviado para o inventário do jogador.");
    setGrantName("");
    setGrantDescription("");
    setGrantQuantity("1");
    setGrantImageId(null);
    setGrantWeightKg("0"); setSale("0");setTraits("");
  }

  function saveCatalogItem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (catalogName.trim().length < 2) {
      setMessage("O item precisa ter um nome com pelo menos dois caracteres.");
      return;
    }
    const body = {
      name: catalogName,
      description: catalogDescription,
      category: catalogCategory,
      inventoryImageAssetId: catalogInventoryImageId,
      mapImageAssetId: catalogMapImageId,
      ...metadata,weightKg: Number(catalogWeightKg),
      effectType: catalogCategory === "consumable" ? catalogEffectType : "none",
      effectValue: catalogEffectType === "none" ? 0 : Number(catalogEffectValue),
      effectDurationSeconds: catalogEffectType === "none" ? 0 : Number(catalogEffectDurationMinutes) * 60,
    };
    const url = "/api/campaigns/" + campaignId + "/economy/items" + (catalogEditingId ? "/" + catalogEditingId : "");
    void perform(() => request(url, {
      method: catalogEditingId ? "PATCH" : "POST",
      body: JSON.stringify(body),
    }), catalogEditingId ? "Cadastro do item atualizado." : "Item cadastrado na campanha.");
    setCatalogName("");
    setCatalogDescription("");
    setCatalogCategory("other");
    setCatalogInventoryImageId(null);
    setCatalogMapImageId(null);
    setCatalogWeightKg("0"); setSale("0");setTraits("");
    setCatalogEffectType("none");
    setCatalogEffectValue("10");
    setCatalogEffectDurationMinutes("10");
    setCatalogOpen(false);
    setCatalogEditingId(null);
  }

  function editCatalogItem(item: CatalogItem) {
    setCatalogOpen(true);
    setCatalogEditingId(item.id);
    setCatalogName(item.name);
    setCatalogDescription(item.description);
    setCatalogCategory(item.category);
    setCatalogInventoryImageId(item.inventoryImageAssetId);
    setCatalogMapImageId(item.mapImageAssetId);
    setTraits(item.traits||"");setSale(String((item.saleCp||0)/100));
    setCatalogWeightKg(String(item.weightKg ?? 0));
    setCatalogEffectType(item.effectType ?? "none");
    setCatalogEffectValue(String(item.effectValue || 10));
    setCatalogEffectDurationMinutes(String(Math.max(1, Math.round((item.effectDurationSeconds || 600) / 60))));
    requestAnimationFrame(()=>document.getElementById("campaign-item-catalog-form")?.scrollIntoView({ behavior: "smooth", block: "center" }));
  }

  function cancelCatalogEdit() {
    setCatalogEditingId(null);
    setCatalogName("");
    setCatalogDescription("");
    setCatalogCategory("other");
    setCatalogInventoryImageId(null);
    setCatalogMapImageId(null);
    setCatalogWeightKg("0"); setSale("0");setTraits("");
    setCatalogEffectType("none");
    setCatalogEffectValue("10");
    setCatalogEffectDurationMinutes("10");
  }

  function deleteCatalogItem(item: CatalogItem) {
    if (!window.confirm("Excluir o cadastro de " + item.name + "?")) return;
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/items/" + item.id, { method: "DELETE" }),
      "Item removido do catálogo.");
  }

  function sendCatalogItemToPlayer(item: CatalogItem) {
    const quantity = Number(catalogSendQuantity);
    if (!selectedPlayerId || !Number.isInteger(quantity) || quantity < 1 || quantity > 9999) {
      setMessage("Selecione um jogador e informe uma quantidade válida.");
      return;
    }
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/players/" + selectedPlayerId + "/inventory", {
      method: "POST",
      body: JSON.stringify({
        name: item.name,
        description: item.description,
        category: item.category,
        quantity,
        imageAssetId: item.inventoryImageAssetId,
        saleCp:item.saleCp,traits:item.traits,weightKg: item.weightKg,
        effectType: item.effectType,
        effectValue: item.effectValue,
        effectDurationSeconds: item.effectDurationSeconds,
      }),
    }), item.name + " enviado para o inventário do jogador.");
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
      body: JSON.stringify({ name: shopName, description: shopDescription, category: shopCategory, priceGp, imageAssetId: shopImageId, storeId: selectedStoreId || null, ...metadata,weightKg: Number(shopWeightKg) }),
    }), "Item adicionado ao catálogo da loja.");
    setShopName("");
    setShopDescription("");
    setShopPriceGp("1");
    setShopImageId(null);
    setShopWeightKg("0"); setSale("0");setTraits("");
  }

  function toggleShopItem(item: ShopItem) {
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/shop/" + item.id, {
      method: "PATCH",
      body: JSON.stringify({ enabled: !item.enabled }),
    }), item.enabled ? "Item ocultado da loja." : "Item disponibilizado na loja.");
  }

  function createStore(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (storeName.trim().length < 2 || storeRegion.trim().length < 2) { setMessage("Informe o nome da loja e a região."); return; }
    void perform(() => request<{ id: string }>("/api/campaigns/" + campaignId + "/economy/stores", { method: "POST", body: JSON.stringify({ name: storeName, region: storeRegion }) }).then((result) => { setSelectedStoreId(result.id); }), "Loja salva. Ela fica fechada até você liberar para os jogadores.");
    setStoreName(""); setStoreRegion("");
  }

  function toggleStore(store: Store) {
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/stores/" + store.id, { method: "PATCH", body: JSON.stringify({ enabled: !store.enabled }) }), store.enabled ? "A loja foi fechada para os jogadores." : "A loja foi liberada para os jogadores.");
  }


  function equipItem(item: InventoryItem, slot: string | null) {
    if (!data.currentPlayerId) return;
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/players/" + data.currentPlayerId + "/inventory/" + item.id + "/equip", { method: "PATCH", body: JSON.stringify({ slot }) }), slot ? item.name + " equipado." : item.name + " guardado na mochila.");
  }

  function revokeItem(playerId: string, item: InventoryItem) {
    if (!window.confirm("Remover " + item.name + " do inventário?")) return;
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/players/" + playerId + "/inventory/" + item.id, {
      method: "DELETE",
    }), "Item removido do inventário.");
  }

  function useConsumable(item: InventoryItem) {
    if (!data.currentPlayerId || item.category !== "consumable") return;
    void perform(() => request("/api/campaigns/" + campaignId + "/economy/players/" + data.currentPlayerId + "/inventory/" + item.id + "/use", {
      method: "POST",
    }), item.name + " utilizado.");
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
{view!=="character" && <>       <div className="panel-heading">
        <div>
          <p className="eyebrow">{campaignName}</p>
          <h2>{view==="catalog"?"Acervo de itens":view==="economy"?"Lojas":"Inventário e moedas"}</h2>
          <p className="notes-subtitle">{view==="economy"?(isMaster?"Vincule o responsável, o mapa e a fachada em Regiões.":"Selecione uma loja aberta para consultar as ofertas."):view==="catalog"?"Cadastre uma vez para colocar no chão, entregar ou vincular a um NPC.":"Veja a carga, os equipamentos e as transações."}</p>
        </div>
        <span className="count-badge">{isMaster ? data.players.length : data.inventory.length}</span>
      </div></>}

      {message && <p className="operation-message economy-message" role="status">{message}</p>}
      {loading ? (
        <div className="empty-state compact-empty"><p>Carregando inventários e carteira…</p></div>
      ) : isMaster ? (
        <>
{view==="character" && <section className="treasury">
          {!data.players.length && <div className="empty-state"><strong>Nenhum jogador na campanha</strong><p>Convide jogadores na visão geral para administrar suas mochilas.</p></div>}
          <div className="party-strip" aria-label="Jogadores">
            {data.players.map(p=><button type="button" key={p.playerId} disabled={busy} aria-pressed={p.playerId===selectedPlayerId}
              onClick={()=>{setSelectedPlayerId(p.playerId);setSearch("");setMessage("")}}>
              <span className="crest-letter">{p.playerName.charAt(0)}</span>
              <span><strong>{p.playerName}</strong><small>{formatCoins(p.balanceCp)} · {formatWeight(p.carrying?.totalWeightKg??0)}</small></span>
            </button>)}
          </div>
          {selectedPlayer && <div className="treasury-layout">
            <div className="satchel">
              <header><small>Inventário de</small><h2>{selectedPlayer.playerName}</h2>
                <div className="satchel-stats">
                  <span><Sigil name="coins"/>{formatCoins(selectedPlayer.balanceCp)}</span>
                  <span><Sigil name="inventory"/>{formatWeight(selectedPlayer.carrying?.totalWeightKg??0)} / {formatWeight(selectedPlayer.carrying?.capacityKg??30)}</span>
                </div>
                <progress aria-label="Carga" max={selectedPlayer.carrying?.capacityKg||1} value={selectedPlayer.carrying?.totalWeightKg||0}/>
                {selectedPlayer.carrying?.overloaded && <b>Sobrecarregado · deslocamento reduzido</b>}
              </header>
              <div className="bag-index">
                <h3>Mochila · {selectedPlayer.inventory.reduce((n,i)=>n+i.quantity,0)}</h3>
                {!!selectedPlayer.inventory.length && <input type="search" placeholder="Buscar item…" aria-label="Buscar na mochila" value={search} onChange={e=>setSearch(e.target.value)}/>}
              </div>
              {!selectedPlayer.inventory.length && <div className="bag-empty"><Sigil name="inventory" size={44}/><strong>Mochila vazia</strong><span>Use “Entregar item” para adicionar o primeiro objeto.</span></div>}
              <div className="bag-list">
              {selectedPlayer.inventory.filter(i=>i.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())).map(i=>
                <article key={i.id} id={"source-inventory-"+i.id}>
                  <div className="bag-icon">{i.imageAssetId?<img alt="" src={campaignImageUrl(campaignId,i.imageAssetId)??undefined}/>:<Sigil name="item"/>}</div>
                  <details><summary>{i.name} × {i.quantity}</summary>
                    <p>{i.description||categoryLabels[i.category]} {i.traits}</p><small>Venda por unidade · {formatCoins(i.saleCp||0)}</small>
                  </details>
                  <small>{formatWeight((i.weightKg||0)*i.quantity)}{i.equipmentSlot?" · Equipado":""}</small>
                  <button type="button" aria-label={"Remover "+i.name} title="Remover item" disabled={busy} onClick={()=>revokeItem(selectedPlayerId,i)}><Sigil name="close" size={16}/></button>
                </article>)}
              {search && <p className="no-match">Nenhum item encontrado.</p>}
              </div>
            </div>
            <aside className="treasury-actions">
              <div className="action-tabs">
                <button type="button" aria-pressed={tool==="wallet"} onClick={()=>setTool("wallet")}><Sigil name="coins"/>Moedas</button>
                <button type="button" aria-pressed={tool==="grant"} onClick={()=>setTool("grant")}><Sigil name="item"/>Entregar item</button>
              </div>
              <div hidden={tool!=="wallet"}>
                <h3>Carteira de {selectedPlayer.playerName}</h3>
                                  <form className="economy-form" onSubmit={adjustWallet}>
                                    <div className="economy-form-row">
                      <label>Operação<select value={walletOperation} onChange={(event) => setWalletOperation(event.target.value as "add" | "remove")}>
                        <option value="add">Adicionar</option><option value="remove">Remover</option>
                      </select></label>
                      <label>Moeda<select value={currency} onChange={(event) => setCurrency(event.target.value as Currency)}>
                        {currencyOptions.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                      </select></label>
                      <label>Quantidade<input type="number" min="1" max="99999999" step="1" value={currencyAmount} onChange={(event) => setCurrencyAmount(event.target.value)} required /></label>
                    </div>
                  <button className="primary-button" type="submit" disabled={busy}>{walletOperation==="add"?"Adicionar moedas a ":"Retirar moedas de "}{selectedPlayer.playerName}</button>
                </form>
              </div>
              <div hidden={tool!=="grant"}>
                <h3>Entregar a {selectedPlayer.playerName}</h3>
                                  <form className="economy-form" onSubmit={grantItem}>
                    <label>Nome do item<input value={grantName} onChange={(event) => setGrantName(event.target.value)} maxLength={100} placeholder="Ex.: Poção de cura" required /></label>
                    <div className="economy-form-row">
                      <label>Categoria<select value={grantCategory} onChange={(event) => setGrantCategory(event.target.value)}>
                        {categoryOptions.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
                      </select></label>
                      <label>Quantidade<input type="number" min="1" max="9999" value={grantQuantity} onChange={(event) => setGrantQuantity(event.target.value)} required /></label>
                      {fields}
                      <label>Peso unitário (kg)<input type="number" min="0" max="10000" step="0.01" value={grantWeightKg} onChange={(event) => setGrantWeightKg(event.target.value)} /></label>
                    </div>
                    <label>Descrição (opcional)<textarea rows={2} value={grantDescription} onChange={(event) => setGrantDescription(event.target.value)} maxLength={1000} placeholder="Detalhes ou observações do item" /></label>
                    <CampaignImageField campaignId={campaignId} imageId={grantImageId} onChange={setGrantImageId} label="Imagem do item" />
                  <button className="primary-button" type="submit" disabled={busy}>Entregar a {selectedPlayer.playerName}</button>
                </form>
              </div>
            </aside>
          </div>}
        </section>}

{view==="catalog"&&<>          <section className="economy-section economy-item-catalog-section">
            <div className="character-section-heading">
              <div>
                <h3>Acervo de itens da campanha</h3>
                <p>Cadastre cada item uma vez. Depois você pode enviá-lo a um jogador ou colocá-lo fisicamente em qualquer mapa do VTT.</p>
              </div>
              <span className="count-badge">{data.catalogItems.length}</span>
            </div>
<details className="foldout" open={catalogOpen} onToggle={e=>setCatalogOpen(e.currentTarget.open)}><summary>{catalogEditingId?"Editar item":"Cadastrar item"}</summary>            <form id="campaign-item-catalog-form" className="economy-catalog-form" onSubmit={saveCatalogItem}>
              <div className="economy-catalog-form-title">
                <strong>{catalogEditingId ? "Editar item cadastrado" : "Novo item"}</strong>
                {catalogEditingId && <button type="button" className="secondary-button compact-button" onClick={cancelCatalogEdit}>Cancelar edição</button>}
              </div>
              <div className="economy-catalog-fields">
                <label>Nome do item<input value={catalogName} onChange={(event) => setCatalogName(event.target.value)} maxLength={100} placeholder="Ex.: Poção de cura menor" required /></label>
                <label>Tipo de item<select value={catalogCategory} onChange={(event) => setCatalogCategory(event.target.value)}>
                  {categoryOptions.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
                </select></label>
                {fields}
                <label>Peso unitário (kg)<input type="number" min="0" max="10000" step="0.01" value={catalogWeightKg} onChange={(event) => setCatalogWeightKg(event.target.value)} /></label>
                <label className="economy-catalog-description">Descrição<textarea rows={3} value={catalogDescription} onChange={(event) => setCatalogDescription(event.target.value)} maxLength={1000} placeholder="Propriedades, origem ou observações…" /></label>
              </div>
              {catalogCategory === "consumable" && (
                <div className="economy-catalog-effect">
                  <div><strong>Efeito da poção</strong><span>Defina o que acontece quando o jogador usa este consumível.</span></div>
                  <label>Tipo de efeito<select value={catalogEffectType} onChange={(event) => setCatalogEffectType(event.target.value)}>
                    {effectOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select></label>
                  {catalogEffectType !== "none" && (
                    <>
                      <label>Potência do efeito<input type="number" min="0.1" max="9999" step="0.5" value={catalogEffectValue} onChange={(event) => setCatalogEffectValue(event.target.value)} /></label>
                      {catalogEffectType !== "heal" && <label>Duração (minutos)<input type="number" min="1" max="10080" step="1" value={catalogEffectDurationMinutes} onChange={(event) => setCatalogEffectDurationMinutes(event.target.value)} /></label>}
                      <p className="help-text">{catalogEffectType === "heal" ? "Recupera esta quantidade de vida imediatamente. Um brilho verde aparece no token por alguns segundos." : catalogEffectType === "strength" ? "Adiciona este valor temporário ao atributo de força." : catalogEffectType === "speed" ? "Adiciona esta quantidade de casas ao deslocamento por movimento." : "Aumenta o deslocamento pelo percentual definido. Ex.: 50 significa +50%."}</p>
                    </>
                  )}
                </div>
              )}
              <div className="economy-catalog-art-grid">
                <div>
                  <CampaignImageField campaignId={campaignId} imageId={catalogInventoryImageId} onChange={setCatalogInventoryImageId} label="Arte do item · inventário" />
                  <p className="help-text">Imagem detalhada que aparece na ficha e na mochila do personagem.</p>
                </div>
                <div>
                  <CampaignImageField campaignId={campaignId} imageId={catalogMapImageId} onChange={setCatalogMapImageId} label="Ícone no mapa · PNG recortado" />
                  <p className="help-text">Imagem usada quando o item estiver no chão do cenário. PNG transparente é recomendado.</p>
                </div>
              </div>
              <div className="economy-catalog-submit">
                <button className="primary-button" type="submit" disabled={busy || catalogName.trim().length < 2}>{catalogEditingId ? "Salvar alterações" : "Cadastrar item"}</button>
                {catalogEditingId && <span className="help-text">As alterações também serão aplicadas às próximas colocações deste item.</span>}
              </div>
            </form></details>

            <div className="economy-catalog-distribution">
              <label>Enviar item para<select value={selectedPlayerId} onChange={(event) => setSelectedPlayerId(event.target.value)} disabled={data.players.length === 0}>
                {data.players.length === 0 ? <option value="">Nenhum jogador</option> : data.players.map((player) => <option key={player.playerId} value={player.playerId}>{player.playerName}</option>)}
              </select></label>
              <label>Quantidade<input type="number" min="1" max="9999" value={catalogSendQuantity} onChange={(event) => setCatalogSendQuantity(event.target.value)} /></label>
              <span className="help-text">Use o botão de envio em cada item para entregar uma cópia ao jogador selecionado.</span>
            </div>

            <div className="economy-catalog-list">
              {data.catalogItems.length === 0 ? (
                <div className="empty-state compact-empty"><strong>Nenhum item cadastrado</strong><p>Cadastre poções, armas, tesouros, itens de missão e outros objetos para reutilizá-los nos mapas.</p></div>
              ) : data.catalogItems.map((item) => (
                <article className="economy-catalog-card" key={item.id}>
                  <div className="economy-catalog-card-art">
                    {item.inventoryImageAssetId ? <img src={campaignImageUrl(campaignId, item.inventoryImageAssetId) ?? undefined} alt="" /> : <span>✧</span>}
                    <span className="economy-catalog-map-art">{item.mapImageAssetId ? "PNG de mapa ✓" : "Sem PNG de mapa"}</span>
                  </div>
                  <div className="economy-catalog-card-copy">
                    <strong>{item.name}</strong><small>Venda: {formatCoins(item.saleCp)}{item.traits && " · "+item.traits}</small>
                    <span>{categoryLabels[item.category] || "Outro"} · {formatWeight(item.weightKg || 0)}</span>
                    {item.category === "consumable" && item.effectType !== "none" && <span className="economy-catalog-effect-tag">{effectLabels[item.effectType] || "Efeito"} · {item.effectValue}{item.effectType === "speed" ? " casas" : item.effectType === "celerity" ? "%" : ""} · {item.effectType === "heal" ? "instantâneo" : Math.round(item.effectDurationSeconds / 60) + " min"}</span>}
                    <p>{item.description || "Sem descrição."}</p>
                  </div>
                  <div className="economy-catalog-card-actions">
                    <button className="primary-button compact-button" type="button" disabled={busy || !selectedPlayerId} onClick={() => sendCatalogItemToPlayer(item)}>Enviar ao jogador</button>
                    <button className="secondary-button compact-button" type="button" disabled={busy} onClick={() => editCatalogItem(item)}>Editar</button>
                    <button className="danger-button" type="button" disabled={busy} onClick={() => deleteCatalogItem(item)}>Excluir</button>
                  </div>
                </article>
              ))}
            </div>
          </section></>}

{view==="economy"&&<>          <section className="economy-section">
            <div className="character-section-heading"><div><h3>Lojas do mundo</h3><p>Crie várias lojas por região. Os itens ficam guardados no catálogo até você abrir as portas para o grupo.</p></div></div>
<details className="foldout"><summary>Criar loja</summary>            <form className="economy-store-create" onSubmit={createStore}>
              <label>Nome da loja<input value={storeName} onChange={(event) => setStoreName(event.target.value)} maxLength={80} placeholder="Ex.: Ferreiro de Valedouro" required /></label>
              <label>Região<input value={storeRegion} onChange={(event) => setStoreRegion(event.target.value)} maxLength={100} placeholder="Cidade, estrada ou reino" required /></label>
              <button className="primary-button" type="submit" disabled={busy}>Salvar loja fechada</button>
            </form></details>
            <div className="economy-store-list">{data.stores.length === 0 ? <div className="empty-state compact-empty"><strong>Nenhuma loja criada</strong><p>Cadastre uma região e monte o estoque abaixo.</p></div> : data.stores.map((store) => <article className={store.enabled ? "economy-store-card open" : "economy-store-card"} key={store.id}>{sign(store)}<div><span className="eyebrow">{store.region}</span><strong>{store.name}</strong><span>{data.shopItems.filter((item) => item.storeId === store.id).length} itens no estoque salvo</span></div><span className={store.enabled ? "economy-availability available" : "economy-availability"}>{store.enabled ? "Aberta aos jogadores" : "Fechada"}</span><button className={store.enabled ? "secondary-button compact-button" : "primary-button"} type="button" disabled={busy} onClick={() => toggleStore(store)}>{store.enabled ? "Fechar loja" : "Liberar loja"}</button></article>)}</div>
            <div className="character-section-heading"><div><h3>Catálogo de itens</h3><p>Selecione a loja de destino. O estoque só aparece para o grupo quando a loja estiver aberta.</p></div></div>
            <label className="economy-store-selector">Editar estoque<select value={selectedStoreId} onChange={(event) => setSelectedStoreId(event.target.value)}><option value="">Mercado geral · sem loja</option>{data.stores.map((store) => <option key={store.id} value={store.id}>{store.name} · {store.region}</option>)}</select></label>
<details className="foldout"><summary>Adicionar produto ao estoque</summary>            <form className="economy-shop-create" onSubmit={createShopItem}>
              <label>Nome<input value={shopName} onChange={(event) => setShopName(event.target.value)} maxLength={100} placeholder="Nome do item" required /></label>
              <label>Categoria<select value={shopCategory} onChange={(event) => setShopCategory(event.target.value)}>{categoryOptions.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
              <label>Preço (PO)<input type="number" min="0.01" max="1000000" step="0.01" value={shopPriceGp} onChange={(event) => setShopPriceGp(event.target.value)} required /></label>
              {fields}
              <label>Peso unitário (kg)<input type="number" min="0" max="10000" step="0.01" value={shopWeightKg} onChange={(event) => setShopWeightKg(event.target.value)} /></label>
              <label className="economy-description-field">Descrição<textarea rows={2} value={shopDescription} onChange={(event) => setShopDescription(event.target.value)} maxLength={1000} placeholder="Descrição do item" /></label>
              <CampaignImageField campaignId={campaignId} imageId={shopImageId} onChange={setShopImageId} label="Imagem do item" />
              <button className="primary-button" type="submit" disabled={busy}>Adicionar à loja</button>
            </form></details>
            <div className="economy-shop-list">
              {offers.length === 0 ? <div className="empty-state compact-empty"><strong>Loja vazia</strong><p>Cadastre os primeiros itens para disponibilizá-los aos jogadores.</p></div> :
                offers.map((item) => (
                  <article className="economy-shop-card" key={item.id} id={"source-shop-" + item.id}>
                    {item.imageAssetId && <img className="economy-item-image" src={campaignImageUrl(campaignId, item.imageAssetId) ?? undefined} alt={item.name} />}
                    <div><strong>{item.name}</strong><small>{item.stock!=null ? "Estoque: "+item.stock+" · " : ""}{item.traits}</small><span>{item.storeName ? item.storeName + " · " + item.storeRegion + " · " : "Estoque geral · "}{categoryLabels[item.category] || "Outro"} · {(item.priceCp / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} PO · {formatWeight(item.weightKg || 0)}</span>{item.description && <p>{item.description}</p>}</div>
                    <div className="economy-shop-actions">
                      <span className={item.enabled ? "economy-availability available" : "economy-availability"}>{item.enabled ? "Disponível" : "Indisponível"}</span>
                      <button className="secondary-button compact-button" type="button" onClick={() => toggleShopItem(item)} disabled={busy||item.stock===0}>{item.stock===0?"Esgotado":item.enabled ? "Ocultar" : "Disponibilizar"}</button>
                    </div>
                  </article>
                ))}
            </div>
          </section></>}
        </>
      ) : (
        <>
{view==="character"&&<>          <section className="economy-section">
            <div className="economy-wallet"><Sigil name="coins" size={32}/>
              <span>Saldo disponível</span>
              <strong>{formatCoins(data.wallet.balanceCp)}</strong>
              <small>{data.wallet.balanceCp.toLocaleString("pt-BR")} moedas de cobre em valor equivalente</small>
            </div>
          </section>

          <section className="economy-section">
            <div className="character-section-heading"><div><h3>Sua mochila</h3><p>Arraste equipamentos até um espaço. No celular, selecione o espaço no próprio item.</p></div><span className="count-badge">{data.inventory.length}</span></div>
            {data.carrying && (
              <div className={data.carrying.overloaded ? "economy-carry-load overloaded" : "economy-carry-load"}>
                <div><strong>{formatWeight(data.carrying.totalWeightKg)} / {formatWeight(data.carrying.capacityKg)}</strong><span>{data.carrying.overloaded ? "Carga excedida · movimento reduzido para 1/3" : "Capacidade de carga disponível"}</span></div>
                <div className="economy-carry-track"><span style={{ width: Math.min(100, data.carrying.capacityKg > 0 ? data.carrying.totalWeightKg / data.carrying.capacityKg * 100 : 100) + "%" }} /></div>
                <small>Itens: {formatWeight(data.carrying.inventoryWeightKg)} · Moedas: {formatWeight(data.carrying.coinWeightKg)} (10 g por PO equivalente)</small>
              </div>
            )}
            {data.activeEffects.length > 0 && (
              <div className="economy-active-effects">
                <strong>Efeitos ativos</strong>
                {data.activeEffects.map((effect) => <span key={effect.id}>{effect.name} · {effect.effectType === "speed" ? "+" + effect.value + " casas" : effect.effectType === "celerity" ? "+" + effect.value + "% movimento" : effect.effectType === "strength" ? "+" + effect.value + " força" : effect.name} · {Math.max(1, Math.ceil(effect.remainingSeconds / 60))} min</span>)}
              </div>
            )}
            {data.inventory.length === 0 ? <div className="empty-state compact-empty"><strong>Seu inventário está vazio</strong><p>O Mestre pode enviar itens ou você pode comprar na loja da campanha.</p></div> :
              <div className="economy-backpack-layout">
                <div className="economy-backpack"><div className="backpack-heading"><span>✦</span><strong>Conteúdo da mochila</strong><small>{data.inventory.length} volumes</small></div><div className="economy-inventory-list">
                  {data.inventory.map((item) => {
                    const wearable = ["equipment", "weapon", "armor"].includes(item.category);
                    return <article className={selectedInventoryItemId === item.id ? "economy-inventory-card selected" : "economy-inventory-card"} key={item.id} id={"source-inventory-" + item.id} draggable={wearable} onDragStart={(event) => { event.dataTransfer.setData("text/plain", item.id); event.dataTransfer.effectAllowed = "move"; }} onClick={() => setSelectedInventoryItemId(item.id)}>
                      {item.imageAssetId ? <img className="economy-item-image" src={campaignImageUrl(campaignId, item.imageAssetId) ?? undefined} alt={item.name} /> : <span className="backpack-item-glyph">{item.category === "weapon" ? "⚔" : item.category === "armor" ? "⬡" : item.category === "consumable" ? "⚗" : "✦"}</span>}
                      <div><strong>{item.name}</strong><span>{categoryLabels[item.category] || "Outro"} · ×{item.quantity}{item.equipmentSlot ? " · Equipado" : ""} · {formatWeight(item.weightKg || 0)} cada</span><small>Venda: {formatCoins(item.saleCp)} · {item.traits}</small></div>
                      {item.category === "consumable" && <button type="button" className="economy-use-item-button" onClick={(event) => { event.stopPropagation(); useConsumable(item); }} disabled={busy || item.effectType === "none"}>Usar</button>}
                      {wearable && <select aria-label={"Equipar " + item.name} value={item.equipmentSlot ?? ""} onClick={(event) => event.stopPropagation()} onChange={(event) => equipItem(item, event.target.value || null)}><option value="">Mochila</option>{equipmentSlots.map(([slot, label]) => <option value={slot} key={slot}>{label}</option>)}</select>}
                    </article>;
                  })}
                </div></div>
                <div className="equipment-paperdoll"><div className="backpack-heading"><span>♙</span><strong>Equipamentos</strong></div><div className="equipment-slots-grid">{equipmentSlots.map(([slot, label]) => { const item = data.inventory.find((entry) => entry.equipmentSlot === slot); return <button key={slot} type="button" className={item ? "equipment-slot filled" : "equipment-slot"} onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; }} onDrop={(event) => { event.preventDefault(); const dragged = data.inventory.find((entry) => entry.id === event.dataTransfer.getData("text/plain")); if (dragged) equipItem(dragged, slot); }} onClick={() => { if (selectedInventoryItemId) { const selected = data.inventory.find((entry) => entry.id === selectedInventoryItemId); if (selected && ["equipment", "weapon", "armor"].includes(selected.category)) equipItem(selected, slot); } }}><span>{slot === "head" ? "◉" : slot === "body" ? "⬡" : slot === "main_hand" ? "⚔" : slot === "off_hand" ? "⛨" : slot === "feet" ? "⌁" : slot === "hands" ? "♧" : "✧"}</span><strong>{label}</strong><small>{item?.name ?? "Arraste aqui"}</small></button>; })}</div><p className="equipment-hint">Escolha um item da mochila e toque em um espaço para equipar.</p></div>
              </div>}
            {selectedInventoryItemId && data.inventory.find((item) => item.id === selectedInventoryItemId) && <aside className="backpack-item-details"><strong>{data.inventory.find((item) => item.id === selectedInventoryItemId)?.name}</strong><p>{data.inventory.find((item) => item.id === selectedInventoryItemId)?.description || "Nenhuma descrição registrada para este item."}</p><button className="secondary-button compact-button" type="button" onClick={() => setSelectedInventoryItemId("")}>Fechar detalhes</button></aside>}
          </section></>}

{view==="economy"&&<>          <section className="economy-section">
            <div className="character-section-heading"><div><h3>Loja da campanha</h3><p>As compras são confirmadas pelo servidor. O valor é debitado da sua carteira.</p></div></div>
            <label>Loja aberta<select value={selectedStoreId} onChange={e=>setSelectedStoreId(e.target.value)}>
              {data.shopItems.some(i=>!i.storeId)&&<option value="">Mercado geral</option>}
              {data.stores.map(store=><option key={store.id} value={store.id}>{store.region} · {store.name}</option>)}
            </select></label>
            {data.stores.filter(store=>store.id===selectedStoreId).map(store=><div key={store.id}>{sign(store)}</div>)}
            {offers.length === 0 ? <div className="empty-state compact-empty"><strong>Nenhum item à venda</strong><p>O Mestre ainda não disponibilizou itens na loja.</p></div> :
              <div className="economy-shop-grid">
                {offers.map((item) => (
                  <article className="economy-shop-card" key={item.id} id={"source-shop-" + item.id}>
                    {item.imageAssetId && <img className="economy-item-image" src={campaignImageUrl(campaignId, item.imageAssetId) ?? undefined} alt={item.name} />}
                    <div><strong>{item.name}</strong><small>{item.stock!=null ? "Estoque: "+item.stock+" · " : ""}{item.traits}</small><span>{item.storeName ? item.storeName + " · " + item.storeRegion + " · " : ""}{categoryLabels[item.category] || "Outro"} · {(item.priceCp / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} PO · {formatWeight(item.weightKg || 0)}</span>{item.description && <p>{item.description}</p>}</div>
                    <div className="economy-shop-buy">
                      <label>Quantidade<input type="number" min="1" max="99" value={purchaseQuantities[item.id] || "1"} onChange={(event) => setPurchaseQuantities((current) => ({ ...current, [item.id]: event.target.value }))} /></label>
                      <button className="primary-button" type="button" onClick={() => purchase(item)} disabled={busy}>Comprar</button>
                    </div>
                  </article>
                ))}
              </div>}
          </section></>}
        </>
      )}

      {view==="character"&&<details className="foldout">
        <summary>Histórico de transações {isMaster?"da companhia":""} · {data.transactions.length}</summary>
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
      </details>}
    </section>
  );
}

export function MasterKit({campaignId, playerId, onManage}: {
  campaignId: string; playerId: string; onManage?: () => void;
}) {
  const [players, setPlayers] = useState<PlayerEconomy[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      controller?.abort();
      clearTimeout(timer);
      controller = new AbortController();
      const {signal} = controller;
      try {
        const result = await request<{players: PlayerEconomy[]}>("/api/campaigns/" + campaignId + "/economy", {signal});
        if (signal.aborted) return;
        setPlayers(result.players);
        setFailed(false);
        const expirations = result.players.flatMap(p => (p.activeEffects ?? []).map(e => Date.parse(e.expiresAt) - Date.now())).filter(ms => ms > 0);
        if (expirations.length) timer = setTimeout(refresh, Math.min(2147483647, Math.min(...expirations) + 500));
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    }
    function changed(event: {campaignId: string}) {
      if (campaignId === event.campaignId) void refresh();
    }
    void refresh();
    campaignSocket.on("campaign:economy:update", changed);
    campaignSocket.on("campaign:character:update", changed);
    campaignSocket.on("connect", refresh);
    return () => {
      controller?.abort();
      clearTimeout(timer);
      campaignSocket.off("campaign:economy:update", changed);
      campaignSocket.off("campaign:character:update", changed);
      campaignSocket.off("connect", refresh);
    };
  }, [campaignId, retry]);

  const player = players?.find(p => p.playerId === playerId);
  if (failed || (players && !player)) return <p role="alert">Inventário indisponível. <button className="secondary-button" onClick={() => setRetry(n => n + 1)}>Tentar de novo</button></p>;
  if (!player) return <p>Carregando mochila…</p>;
  const {carrying, inventory} = player;
  return <section className="sheet-kit" key={playerId}>
    <header><h3>Equipamentos e mochila</h3>{onManage && <button className="secondary-button" onClick={onManage}>Gerenciar itens e moedas</button>}</header>
    <div className="sheet-metrics">
      <div><small>Carteira</small><strong>{formatCoins(player.balanceCp)}</strong></div>
      {carrying && <>
        <div><small>Carga total</small><strong>{formatWeight(carrying.totalWeightKg)} / {formatWeight(carrying.capacityKg)}</strong></div>
        <div><small>Peso dos itens</small><strong>{formatWeight(carrying.inventoryWeightKg)}</strong></div>
        <div><small>Peso das moedas</small><strong>{formatWeight(carrying.coinWeightKg)}</strong></div>
      </>}
    </div>
    {carrying?.overloaded && <p className="sheet-warning">Sobrecarregado · deslocamento reduzido</p>}
    {player.activeEffects?.map(effect => <p key={effect.id}>{effect.name} · {effect.value} · até {formatDate(effect.expiresAt)}</p>)}
    <div className="sheet-kit-groups">
      {[true,false].map(equipped => {
        const items = inventory.filter(i => Boolean(i.equipmentSlot) === equipped);
        return <div key={String(equipped)}>
          <h4>{equipped ? "Em uso" : "Na mochila"} · {items.reduce((n,i) => n+i.quantity,0)}</h4>
          {!items.length && <p>{equipped ? "Nenhum item equipado." : "Mochila vazia."}</p>}
          {items.map(i => <details key={i.id}>
            <summary>
              {i.imageAssetId ? <img alt="" src={campaignImageUrl(campaignId,i.imageAssetId) ?? undefined}/> : <Sigil name="item"/>}
              <span>{i.name} × {i.quantity}<small>{equipmentSlots.find(([slot]) => slot === i.equipmentSlot)?.[1] ?? categoryLabels[i.category]} · {formatWeight(i.weightKg * i.quantity)}</small></span>
              <span aria-hidden="true">⌄</span>
            </summary>
            {i.description && <p>{i.description}</p>}
            {i.traits && <p>{i.traits}</p>}
            <p>Por unidade · {formatWeight(i.weightKg)} · Venda por {formatCoins(i.saleCp)}</p>
          </details>)}
        </div>;
      })}
    </div>
  </section>;
}
