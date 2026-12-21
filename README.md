# Projeção ICM Bambé — Lumina Worship
**Lumina Worship v85.6** — projection, worship, igreja, maranata, lumina

Sistema de projeção para cultos: louvores, Bíblia offline (ARA, ARC, NVI, NTLH), telão, retorno de palco, controle remoto pelo celular, câmeras, PowerPoint e mesa de som.

Código recuperado do instalador `Projecao-ICM-Bambe-Setup-v81.exe` (NSIS). Os binários do instalador não estão versionados aqui:

- `Lumina-Worship.exe`: launcher em Go (porta 38451) que serve `lumina_worship.html`. O código-fonte Go **não** veio no instalador.
- `Desinstalar.exe`: desinstalador NSIS.

## Rodar em desenvolvimento

```bash
npm start
```

Abre em `http://localhost:3000`:

- Painel do operador: `/`
- Telão: `/projection.html`
- Retorno de palco: `/stage.html`
- Controle remoto: `/remote.html`

## Estrutura

- `server.js`: servidor Node (sem dependências externas)
- `public/`: front-end modular (console, telão, remoto, palco)
- `lumina_worship.html`: build em arquivo único usado pelo launcher Windows
- `Lumina-Local-Server.ps1`: servidor alternativo em PowerShell

## Como gerar o lumina_worship.html

Edite os arquivos em `public/` e depois rode:

```bash
python3 tools/sync-bundle.py
```

O script aplica as mudanças de `public/` sobre o `lumina_worship.html` original da v81 e gera a nova versão. Para instalar no PC da igreja, substitua o `lumina_worship.html` na pasta onde o app foi instalado.

## Mudanças da v83

- Botão **FUNDO** ao lado do ■ na barra de cima: liga e desliga o telão (fundo ICM Bambé) na 2ª tela. Desligado (vermelho, "SEM FUNDO"), a 2ª tela fica livre para o PowerPoint. Projetar uma letra com o fundo desligado religa o telão. O botão acompanha o estado real do telão (`/api/health` → `kiosk`).

## Mudanças da v82

- Texto entre `( )` ou `[ ]` e a marcação `FINAL:` aparecem em amarelo.
- Slide de PowerPoint importado cobre o tema ou papel de parede no telão.
- **PowerPoint da Microsoft por cima do telão:** `PowerPoint-Por-Cima.exe` (código em `ajudante/exe`, Go, compilado para Windows) fica rodando escondido e se registra para iniciar com o Windows (HKCU\...\Run). Quando uma apresentação do PowerPoint (F5, classe `screenClass`) fica atrás de outra janela, ele pede ao próprio `Lumina-Worship.exe` para fechar o telão (`/api/close-telao-kiosk`) e, se ainda houver janela por cima, minimiza essa janela. Quando a apresentação termina, reabre o telão no mesmo monitor (`/api/open-telao-kiosk`). Registro em `%TEMP%\Lumina-PowerPoint-Por-Cima.log`. `/desligar` tira da inicialização. O mesmo programa com o nome `Diagnostico-PowerPoint.exe` gera um relatório. Compilar: `cd ajudante/exe && GOOS=windows GOARCH=amd64 go build -ldflags "-H windowsgui" -o PowerPoint-Por-Cima.exe .`
- Clique simples só mostra a letra. Projetar no telão: Enter ou duplo clique. Com o louvor já ao vivo, o clique simples continua trocando de slide.
- A Tela de Prévia mostra o próximo slide.
- Ao sair da Bíblia e voltar ao painel, o capítulo não fica na área de slides (volta o item anterior).
- Temas Rápidos saíram da lateral e foram para o menu **Tema** da barra superior.
- A letra diminui automaticamente quando o texto não cabe no slide.

## v85: CIAs em Arial Black e slides no pacote

- Opção "Letras dos slides em Arial Black" (ligada): o ajudante faz uma cópia do .pptx com todas as letras em Arial Black (o original usa "Futura XBlk BT", que costuma faltar no Windows) e abre essa cópia.
- O pacote do usuário traz a pasta `Slides-CIAs` com o arquivo já convertido; o ajudante copia sozinho para `%LOCALAPPDATA%\Lumina\Slides-CIAs` na primeira vez. O .pptx não fica no Git (passa de 100 MB).

## v84: CIAs com animação

- Botão roxo **CIAs 🎬** ao lado do FUNDO: acha sozinho os arquivos do PowerPoint (Área de Trabalho, Downloads, Documentos) e traz para dentro do Lumina com um clique, ou por arrastar.
- O ajudante `PowerPoint-Por-Cima.exe` agora atende em `127.0.0.1:38452`: guarda os arquivos em `%LOCALAPPDATA%\Lumina\Slides-CIAs`, descobre em qual slide começa cada louvor (pelo "N - TÍTULO" do slide; o índice do arquivo só completa) e abre o PowerPoint direto nos slides do louvor.
- Louvores das CIAs com slide animado ganham 🎬; ao projetar, abre o PowerPoint em vez da letra (pode desligar na janela CIAs).
- Ajudante novo substitui sozinho o antigo que estiver rodando.

