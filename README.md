# SantaMarket — Quiniela Navideña estilo Polymarket

Página web estática (HTML + CSS + JS puro, sin backend) diseñada para organizar una quiniela estilo **Polymarket** con tus amigos y adivinar quién le regala a quién en el intercambio navideño.

## Características
- **Mercados de predicción con AMM (CPMM):** Cada pareja (`¿X le regala a Y?`) tiene acciones **SÍ** y **NO** cuyo precio/probabilidad sube o baja automáticamente según las apuestas.
- **Gráficos interactivos (Chart.js):**
  - Gráfico de historial de probabilidad en el mercado destacado y en cada mercado individual (`6H`, `24H`, `TODO`).
  - Gráfico de barras con el **Top de favoritos** del intercambio.
  - Gráfico comparativo de portafolios en la **Tabla de Posiciones**.
- **Matriz de Probabilidades:** Mapa de calor (`Quién regala × Quién recibe`) para ver todas las probabilidades de un vistazo.
- **Modo Organizador:** Configura los nombres reales de tu grupo y, el día del intercambio, resuelve todos los mercados para pagar $1.00 por cada acción ganadora.
- **Sincronización sin servidor:** Guarda automáticamente en `localStorage` y permite **copiar un enlace con el estado completo** o **exportar/importar JSON** para compartir la quiniela por WhatsApp.

## Cómo personalizar con tus amigos
1. Abre [`data.js`](data.js) y edita la lista `DEFAULT_FRIENDS` con los nombres reales de tu grupo:
   ```js
   const DEFAULT_FRIENDS = [
     "Sofía",
     "Mateo",
     "Valentina",
     "Diego",
   ];
   ```
   *(También puedes hacerlo directamente desde el botón **"Grupo / Resolver"** en la página).*

## Cómo subirla a GitHub Pages
1. Crea un repositorio nuevo en GitHub (por ejemplo `quiniela-navidena`).
2. Sube los archivos de esta carpeta (`index.html`, `styles.css`, `data.js`, `app.js`, `README.md`) a la rama `main`.
3. En tu repositorio ve a **Settings → Pages → Source**, selecciona **Deploy from a branch** (`main` / `/ (root)`) y guarda.
4. En ~1 minuto tendrás tu enlace `https://tu-usuario.github.io/quiniela-navidena/` listo para compartir.
