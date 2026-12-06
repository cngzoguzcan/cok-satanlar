// Ticimax - Son X günün çok satanlarını hesaplayıp JSON dosyasına yazar.
// Çalıştırma:  TICIMAX_UYE_KODU=xxxx node guncelle.js
// Ayarlar ortam değişkenleriyle değiştirilebilir (aşağıya bakın).

const fs = require("fs");
const path = require("path");
const soap = require("soap");

const SITE = (process.env.TICIMAX_SITE || "https://www.ya-manstore.com").replace(/\/$/, "");
const UYE_KODU = process.env.TICIMAX_UYE_KODU;           // Web servis yetki kodu (GİZLİ!)
const GUN = Number(process.env.GUN || 30);                // Kaç günlük satış
const ADET = Number(process.env.ADET || 6);               // Kaç ürün listelensin
const CIKTI = process.env.CIKTI || "docs/cok-satanlar.json";
const KAYIT = 100;                                        // Servisten sayfa başına sipariş

// Sayılmayacak sipariş durumları: iptal, iade ve talepleri
const HARIC_DURUMLAR = new Set([8, 9, 11, 12, 13, 14, 15, 16, 17]);

// ---------- yardımcılar ----------
const dizi = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const sayi = (x) => { const n = parseFloat(String(x ?? "").replace(",", ".")); return isNaN(n) ? 0 : n; };
const dogru = (x) => x === true || x === "true" || x === 1 || x === "1";
const tl = (n) => "₺" + new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);

// WSDL'deki alan sırasına göre (WCF sıraya duyarlıdır) ve sadece var olan alanlarla nesne kurar
function sablonaUydur(sablon, deger) {
  if (!sablon || typeof sablon !== "object") return deger;
  const out = {};
  for (const k of Object.keys(sablon)) {
    if (k === "targetNSAlias" || k === "targetNamespace") continue;
    if (deger[k] !== undefined) out[k] = deger[k];
  }
  return out;
}

function metotGirdisi(client, metot) {
  const servis = Object.values(client.describe())[0];
  const port = Object.values(servis)[0];
  if (!port[metot]) throw new Error(`${metot} metodu WSDL'de bulunamadı`);
  const girdi = port[metot].input;
  const adlar = Object.keys(girdi).filter((k) => k !== "targetNSAlias" && k !== "targetNamespace");
  return { girdi, adlar };
}

async function istemci(servisAdi) {
  const url = `${SITE}/Servis/${servisAdi}.svc`;
  const c = await soap.createClientAsync(url + "?wsdl");
  c.setEndpoint(url);
  return c;
}

// ---------- 1) Siparişleri çek ve ürün kartı bazında topla ----------
async function satislariTopla(siparisClient) {
  const { girdi, adlar } = metotGirdisi(siparisClient, "SelectSiparis");
  const [pKod, pFiltre, pSayfa] = adlar;
  const bitis = new Date();
  const baslangic = new Date(bitis.getTime() - GUN * 24 * 3600 * 1000);

  const filtre = sablonaUydur(girdi[pFiltre], {
    EntegrasyonAktarildi: -1,
    IptalEdilmisUrunler: false,
    OdemeDurumu: -1,
    OdemeTipi: -1,
    SiparisDurumu: -1,
    SiparisID: -1,
    SiparisTarihiBas: baslangic.toISOString(),
    SiparisTarihiSon: bitis.toISOString(),
    TedarikciID: -1,
    UyeID: -1,
  });

  const toplam = new Map(); // UrunKartiID -> adet
  let index = 0, sayfa = 0, siparisSayisi = 0;
  while (sayfa++ < 200) {
    const sayfalama = sablonaUydur(girdi[pSayfa], {
      BaslangicIndex: index, KayitSayisi: KAYIT,
      SiralamaDeger: "ID", SiralamaDegeri: "ID", SiralamaYonu: "DESC",
    });
    const [sonuc] = await siparisClient.SelectSiparisAsync({ [pKod]: UYE_KODU, [pFiltre]: filtre, [pSayfa]: sayfalama });
    const siparisler = dizi(sonuc?.SelectSiparisResult?.WebSiparis);
    for (const s of siparisler) {
      const durum = Number(s.SiparisDurumu ?? s.Durum ?? -1);
      if (HARIC_DURUMLAR.has(durum)) continue;
      siparisSayisi++;
      for (const u of dizi(s.Urunler?.WebSiparisUrun)) {
        if (HARIC_DURUMLAR.has(Number(u.Durum ?? -1))) continue;
        const id = Number(u.UrunKartiID);
        if (!id) continue;
        toplam.set(id, (toplam.get(id) || 0) + sayi(u.Adet));
      }
    }
    if (siparisler.length < KAYIT) break;
    index += KAYIT;
  }
  console.log(`Son ${GUN} gün: ${siparisSayisi} geçerli sipariş, ${toplam.size} farklı ürün.`);
  return [...toplam.entries()].sort((a, b) => b[1] - a[1]);
}

// ---------- 2) Ürün kartı bilgilerini çek ----------
function urunBilgisi(k) {
  if (!k || !dogru(k.Aktif)) return null;
  const varyasyonlar = dizi(k.Varyasyonlar?.Varyasyon).filter((v) => v.Aktif === undefined || dogru(v.Aktif));
  const stoklu = varyasyonlar.filter((v) => sayi(v.StokAdedi) > 0);
  if (!stoklu.length) return null; // stokta yoksa listeleme
  const v = stoklu[0];
  const kdv = dogru(v.KdvDahil) ? 1 : 1 + sayi(v.KdvOrani) / 100;
  const satis = sayi(v.SatisFiyati) * kdv;
  const indirimli = sayi(v.IndirimliFiyati ?? v["İndirimliFiyati"]) * kdv;

  let resim = "";
  const r = k.Resimler;
  const adaylar = typeof r === "string" ? [r] : dizi(r?.string ?? r?.UrunResim ?? r);
  for (const a of adaylar) { resim = typeof a === "string" ? a : a?.Resim || a?.Url || a?.ResimUrl || ""; if (resim) break; }

  let link = String(k.UrunSayfaAdresi || "");
  if (link && !/^https?:/i.test(link) && !link.startsWith("/")) link = "/" + link;

  return {
    ad: String(k.UrunAdi || "").trim(),
    link,
    resim,
    fiyat: tl(indirimli > 0 && indirimli < satis ? indirimli : satis),
    eski: indirimli > 0 && indirimli < satis ? tl(satis) : "",
  };
}

async function urunGetir(urunClient, id) {
  const { girdi, adlar } = metotGirdisi(urunClient, "SelectUrun");
  const [pKod, pFiltre, pSayfa] = adlar;
  const filtre = sablonaUydur(girdi[pFiltre], {
    Aktif: 1, Firsat: -1, Indirimli: -1, Vitrin: -1,
    KategoriID: -1, MarkaID: -1, TedarikciID: -1,
    ToplamStokAdediBas: 0, ToplamStokAdediSon: 9999999,
    UrunKartiID: id,
  });
  const sayfalama = sablonaUydur(girdi[pSayfa], {
    BaslangicIndex: 0, KayitSayisi: 1, SiralamaDeger: "ID", SiralamaDegeri: "ID", SiralamaYonu: "DESC",
  });
  const [sonuc] = await urunClient.SelectUrunAsync({ [pKod]: UYE_KODU, [pFiltre]: filtre, [pSayfa]: sayfalama });
  return dizi(sonuc?.SelectUrunResult?.UrunKarti)[0];
}

// ---------- ana akış ----------
async function main() {
  if (!UYE_KODU) throw new Error("TICIMAX_UYE_KODU tanımlı değil.");
  if (process.argv.includes("--describe")) {
    const c = await istemci(process.argv[3] || "SiparisServis");
    console.log(JSON.stringify(c.describe(), null, 2));
    return;
  }
  const siparisClient = await istemci("SiparisServis");
  const urunClient = await istemci("UrunServis");
  const sirali = await satislariTopla(siparisClient);

  const urunler = [];
  for (const [id] of sirali) {
    if (urunler.length >= ADET) break;
    try {
      const bilgi = urunBilgisi(await urunGetir(urunClient, id));
      if (bilgi && bilgi.ad && bilgi.link) urunler.push(bilgi);
    } catch (e) {
      console.warn(`Ürün ${id} alınamadı: ${e.message}`);
    }
  }

  if (!urunler.length) throw new Error("Hiç ürün bulunamadı; eski dosya korunuyor.");
  fs.mkdirSync(path.dirname(CIKTI), { recursive: true });
  fs.writeFileSync(CIKTI, JSON.stringify({ guncelleme: new Date().toISOString(), gun: GUN, urunler }, null, 2) + "\n");
  console.log(`${urunler.length} ürün ${CIKTI} dosyasına yazıldı.`);
}

if (require.main === module) {
  main().catch((e) => { console.error("HATA:", e.message); process.exit(1); });
}
module.exports = { urunBilgisi, sablonaUydur, dizi };
