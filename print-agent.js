require('dotenv').config();
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { print, getPrinters } = require('pdf-to-printer');
const { PDFDocument } = require('pdf-lib');

const SERVER_URL = process.env.SERVER_URL;
const API_KEY = process.env.AGENT_API_KEY;
const TEMP_DIR = path.join(__dirname, 'temp_prints');

if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR);

let isBusy = false;

async function resolvePrinterName() {
  const printers = await getPrinters();
  const exact = printers.find(p => p.name.toLowerCase() === (process.env.PRINTER_NAME || '').toLowerCase());
  if (exact) return exact.name;
  const hpMatch = printers.find(p => p.name.toLowerCase().includes('hp ink tank') || p.name.toLowerCase().includes('319') || p.name.toLowerCase().includes('310'));
  return hpMatch ? hpMatch.name : process.env.PRINTER_NAME;
}

async function convertImageToPdf(imagePath, outputPdfPath) {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595.28, 841.89]);
  const imgBytes = fs.readFileSync(imagePath);
  const ext = path.extname(imagePath).toLowerCase();
  const img = ext === '.png' ? await pdfDoc.embedPng(imgBytes) : await pdfDoc.embedJpg(imgBytes);

  const dims = img.scaleToFit(555, 800);
  page.drawImage(img, {
    x: (595.28 - dims.width) / 2,
    y: (841.89 - dims.height) / 2,
    width: dims.width,
    height: dims.height,
  });

  fs.writeFileSync(outputPdfPath, await pdfDoc.save());
}

async function pollAndPrint() {
  if (isBusy) return;
  isBusy = true;

  try {
    const res = await axios.get(`${SERVER_URL}/api/agent/next-job`, {
      headers: { 'x-agent-key': API_KEY }
    });

    const job = res.data.job;
    if (!job) {
      isBusy = false;
      return;
    }

    console.log(`[NEW JOB] Order: ${job.order_id} | File: ${job.file_name} | Copies: ${job.copies} | Mode: ${job.color_mode}`);

    const localRawPath = path.join(TEMP_DIR, job.stored_file);
    const fileRes = await axios.get(`${SERVER_URL}/api/agent/download/${job.stored_file}`, {
      headers: { 'x-agent-key': API_KEY },
      responseType: 'arraybuffer'
    });
    fs.writeFileSync(localRawPath, fileRes.data);

    let printablePdfPath = localRawPath;
    if (!job.stored_file.toLowerCase().endsWith('.pdf')) {
      printablePdfPath = localRawPath + '.pdf';
      await convertImageToPdf(localRawPath, printablePdfPath);
    }

    const printerName = await resolvePrinterName();
    console.log(`[PRINTING] Sending to ${printerName}...`);

    await print(printablePdfPath, {
      printer: printerName,
      copies: job.copies,
      monochrome: job.color_mode === 'BW'
    });

    await axios.post(`${SERVER_URL}/api/agent/job-status`, {
      order_id: job.order_id,
      status: 'COMPLETED'
    }, { headers: { 'x-agent-key': API_KEY } });

    console.log(`[COMPLETED] Order ${job.order_id} printed successfully!`);

    if (fs.existsSync(localRawPath)) fs.unlinkSync(localRawPath);
    if (fs.existsSync(printablePdfPath)) fs.unlinkSync(printablePdfPath);

  } catch (err) {
    console.error('[ERROR]', err.message);
  } finally {
    isBusy = false;
  }
}

console.log('🖨️ HP Ink Tank 319 Print Agent Started! Waiting for paid print jobs...');
setInterval(pollAndPrint, 3000);
