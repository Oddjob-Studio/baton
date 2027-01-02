// Asks your passkey to sign what the page shows, then sends both off.
const bytes = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const text = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function post(path, body, type) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": type }, body });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error ?? "You may have been signed out. Reload the page and try again.");
  return data;
}

for (const form of document.querySelectorAll("form[data-sign]")) {
  const problem = form.querySelector("[data-problem]");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector("button");
    button.disabled = true;
    problem.hidden = true;
    try {
      const { order, challenge, domain, keys } = await post(form.dataset.sign, new URLSearchParams(new FormData(form)).toString(), "application/x-www-form-urlencoded");
      const made = await navigator.credentials.get({ publicKey: {
        challenge: bytes(challenge), rpId: domain, userVerification: "required",
        allowCredentials: keys.map((id) => ({ type: "public-key", id: bytes(id) })),
      } });
      const proof = {
        id: made.id, clientDataJSON: text(made.response.clientDataJSON),
        authenticatorData: text(made.response.authenticatorData), signature: text(made.response.signature),
      };
      location.assign((await post("/runs", JSON.stringify({ order, proof }), "application/json")).next);
    } catch (err) {
      problem.textContent = err.name === "NotAllowedError" ? "That was cancelled or timed out. Nothing was sent." : err.message;
      problem.hidden = false;
      button.disabled = false;
    }
  });
}
