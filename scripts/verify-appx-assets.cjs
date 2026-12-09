const fs = require('fs');
const path = require('path');

const assetsDir = path.join(__dirname, '..', 'store-resources', 'appx');

const expectedAssets = [
  { file: 'StoreLogo.png', width: 50, height: 50 },
  { file: 'Square44x44Logo.png', width: 44, height: 44 },
  { file: 'Square150x150Logo.png', width: 150, height: 150 },
  { file: 'Wide310x150Logo.png', width: 310, height: 150 },
  { file: 'SmallTile.png', width: 71, height: 71 },
  { file: 'LargeTile.png', width: 310, height: 310 }
];

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

if (!fs.existsSync(assetsDir)) {
  console.error(`[StoreAssets] ERRO: Pasta obrigatória não encontrada: ${assetsDir}`);
  process.exit(1);
}

for (const asset of expectedAssets) {
  const fullPath = path.join(assetsDir, asset.file);
  if (!fs.existsSync(fullPath)) {
    console.error(`[StoreAssets] ERRO: Ícone AppX obrigatório ausente: ${fullPath}`);
    process.exit(1);
  }
  const buf = fs.readFileSync(fullPath);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    console.error(`[StoreAssets] ERRO: Arquivo não é um PNG válido: ${asset.file}`);
    process.exit(1);
  }
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (w !== asset.width || h !== asset.height) {
    console.error(`[StoreAssets] ERRO: Dimensão inválida em ${asset.file}: ${w}x${h} (esperado ${asset.width}x${asset.height})`);
    process.exit(1);
  }
  console.log(`[StoreAssets] OK: ${asset.file} (${w}x${h}, ${buf.length} bytes)`);
}

console.log('[StoreAssets] Todos os ícones personalizados da Microsoft Store foram validados.');
