# Documenta

Documenta: escáner de documentos para Android, de alta calidad, sin anuncios ni marcas de agua. Todo se procesa en el teléfono.

**Descargar la última versión:** [torogoz.apk](https://github.com/kevinporsv/torogoz-scan/releases/latest/download/torogoz.apk)

## Qué hace
- Recorta cada hoja sola (bordes rectos o curvos); si la foto ya es la hoja completa, no la recorta.
- Revisión deslizando entre páginas: filtro por página o para todas, recortar, girar, quitar.
- Filtros que respetan el color: Original, Mejorado, Sin sombras, Grises, Blanco y negro.
- Editar después con el lápiz: cada página guarda su foto original.
- PDF de alta calidad (sin recomprimir): 1, 2, 4 o todas por hoja; Ajustada, Carta o A4; toda la hoja, centrado a un tamaño o tarjetas a tamaño real.
- Guardar en Descargas/Documenta o compartir.
- Se actualiza sola desde este repositorio.

## Cómo se publica una versión
1. Sube `versionCode` y `versionName` en `app/build.gradle.kts`.
2. Haz push a `main`: GitHub Actions compila, firma y crea el release `vX.Y.Z` con `torogoz.apk`, y actualiza `version.json`.
3. La app instalada ve la versión nueva y se actualiza.

La firma usa `firma/torogoz.p12` (se crea sola la primera vez) y el secreto `KEYSTORE_PASSWORD`.

## Estructura
- `app/src/main/assets/www/` — interfaz y procesamiento (HTML, JavaScript, OpenCV.js).
- `app/src/main/java/.../MainActivity.kt` — cámara, galería, guardar o compartir PDF, botón Atrás y actualizaciones.
