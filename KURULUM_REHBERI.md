# Talep Avcısı — Hızlı Kurulum Rehberi

## 1. Telegram Botunu Bağla (2 Dakika)
1. Telegram'da **`@BotFather`**'ı aç, **`/newbot`** yaz, bot adını ver ve sana verilen **`TOKEN`**'ı kopyala.
2. Oluşturduğun yeni bota girip **`Başlat (Start)`** de.
3. Tarayıcıda şu adresi aç: `https://api.telegram.org/bot<TOKEN>/getUpdates` → gelen JSON içindeki `"chat":{"id": 123456789}` numarasını al.
4. Bu klasörde **`.env.example`** dosyasının kopyasını **`.env`** olarak kaydet ve doldur:
   ```env
   TELEGRAM_BOT_TOKEN=123456:ABC...
   TELEGRAM_CHAT_ID=123456789
   ```
5. Test etmek için terminale yaz: `node scanner.js --test`

## 2. Çerez / Giriş Gerektiren Siteleri Açma (R10.net, Bionluk vb.)
1. Kendi hesabınla tarayıcıdan siteye giriş yap.
2. DevTools (`F12`) → **Network** → sayfayı yenile → ilk isteğin **`Cookie`** header değerini kopyala.
3. **`data/cookies/r10.txt`** (veya `bionluk.txt`) içine yapıştır (dosyayı kimseyle paylaşma).
4. **`config.json`** içinde ilgili kaynağın `"enabled": false` satırını `"enabled": true` yap.
   - *Not: Bir site CAPTCHA veya erişim engeli verirse bot zorlamaz, güvenli şekilde atlayıp konsola yazar.*

## 3. Çalıştırma
- **Tek tarama:** `scan-once.bat`
- **Sürekli otomatik takip (her 10 dk):** `start.bat`
- **Anahtar kelime / süre ayarı:** `config.json` (`keywords`, `excludeWords`, `intervalMinutes`, `minScore`)
