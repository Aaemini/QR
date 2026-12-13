# QR Print Shop — पूरा सेटअप गाइड (हिंदी में)

## 1. `.env` फाइल बनाएं
- `backend/.env.example` की कॉपी बनाकर `backend/.env` नाम दें और अपना Admin Password, Cash PIN व Razorpay Keys डालें।
- `windows-print-agent/.env.example` की कॉपी बनाकर `windows-print-agent/.env` नाम दें।

## 2. Backend चालू करें
```bash
cd backend
npm install
npm start
```
ब्राउज़र में `http://localhost:5000` खोलें।

## 3. Windows 11 Print Agent चालू करें
```bash
cd windows-print-agent
npm install
npm start
```
यह अपने आप आपके **HP Ink Tank 319** प्रिंटर पर पेड ऑर्डर्स प्रिंट करेगा।
