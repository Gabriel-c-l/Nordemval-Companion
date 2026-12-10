import { useState, type ChangeEvent } from "react";

type Props = {
  campaignId: string;
  imageId: string | null;
  label?: string;
  onChange: (imageId: string | null) => void;
};

type UploadResponse = { imageId?: string; error?: string };

export function campaignImageUrl(campaignId: string, imageId: string | null): string | null {
  return imageId
    ? "/api/campaigns/" + encodeURIComponent(campaignId) + "/images/" + encodeURIComponent(imageId)
    : null;
}

export function CampaignImageField({ campaignId, imageId, label = "Imagem", onChange }: Props) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size <= 0 || file.size > 8 * 1024 * 1024) {
      setMessage("Escolha uma imagem de até 8 MB.");
      event.target.value = "";
      return;
    }
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
      setMessage("Formatos aceitos: PNG, JPEG, WebP ou GIF.");
      event.target.value = "";
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const query = new URLSearchParams({ name: file.name });
      const response = await fetch("/api/campaigns/" + encodeURIComponent(campaignId) + "/images?" + query.toString(), {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      });
      const result = await response.json().catch(() => ({})) as UploadResponse;
      if (!response.ok || !result.imageId) throw new Error(result.error || "Não foi possível enviar a imagem.");
      onChange(result.imageId);
      event.target.value = "";
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível enviar a imagem.");
    } finally {
      setBusy(false);
    }
  }

  const url = campaignImageUrl(campaignId, imageId);
  return (
    <div className="campaign-image-field">
      <label className="campaign-image-upload">
        <span className="campaign-image-upload-icon" aria-hidden="true">✧</span>
        <span className="campaign-image-upload-copy">
          <strong>{label}</strong>
          <small>Adicione um retrato, artefato ou ilustração à crônica · PNG, JPEG, WebP ou GIF · até 8 MB</small>
        </span>
        <span className="campaign-image-upload-action">{busy ? "Invocando imagem…" : "Escolher imagem"}</span>
        <input
          type="file"
          aria-label={"Escolher imagem para " + label}
          accept="image/png,image/jpeg,image/webp,image/gif"
          onChange={(event) => void upload(event)}
          disabled={busy}
        />
      </label>
      {url && (
        <div className="campaign-image-preview">
          <img src={url} alt="Prévia da imagem" />
          <button type="button" className="secondary-button compact-button" onClick={() => onChange(null)} disabled={busy}>Remover imagem</button>
        </div>
      )}
      {busy && <small role="status">Enviando imagem…</small>}
      {message && <small className="help-text" role="alert">{message}</small>}
    </div>
  );
}
