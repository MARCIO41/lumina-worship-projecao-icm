# Projeção ICM Bambé — 86.0.9 Oficial

Sistema de projeção para cultos com layout compacto e divisórias ajustáveis.
Esta é a versão oficial distribuída para Windows (23/12/2026).

## Como executar

1. Baixe o [pacote oficial completo](releases/Projecao-ICM-Bambe-v86.0.9-Completo.tar.xz).
2. Extraia todos os arquivos do pacote para a mesma pasta (7-Zip ou `tar -xf Projecao-ICM-Bambe-v86.0.9-Completo.tar.xz` no Windows).
3. Abra `Iniciar-Lumina-App.vbs`. O inicializador abre o programa e o agente do PowerPoint.
4. Para atualizar uma instalação existente das versões 86.0.6 a 86.0.8, use o executável de atualização na pasta `releases/` dentro do pacote completo.

O Windows deve ter Microsoft PowerPoint instalado para apresentações animadas. Os arquivos PPTX originais das CIAs não estavam no pacote disponível e devem ser importados separadamente.
Não estão incluídos dados locais do operador, listas de cultos ou alterações particulares de cada computador.

## Versão oficial

- 792 louvores tradicionais, 754 de 2027, 230 das CIAs e 593 avulsos incorporados.
- Realces, BIS, títulos centralizados e amarelo do editor padronizado.
- Contador de slides configurável e seleção de monitores para igreja e púlpito.
- Agente PowerPoint com inicialização automática.
- O arquivo principal é `lumina_worship.html`; a pasta `public/` contém recursos do telão, Bíblia, palco, remoto e demais módulos.
- Os executáveis Windows originais estão incluídos. Seus fontes nativos não estão disponíveis neste pacote recuperado; o código HTML, JS, CSS e servidor distribuídos estão aqui.
- A execução física com múltiplos monitores e o PowerPoint ainda requer confirmação no Windows.
- Arquivos anteriores do repositório permanecem por compatibilidade. A versão atual é identificada em `version.json`.

## Histórico anterior

# Projeção ICM Bambé (Lumina Worship) v83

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

## Manual rápido - projeção e integração VBOX Link 1.0.3

1. No Windows, faça backup das listas, mídias e configurações. Instale o pacote oficial 86.0.9 seguindo as instruções acima e aplique o plugin VBOX Link integrado 1.0.3, quando necessário.
2. Conecte a tela do telão; pressione Win + P e escolha **Estender**. Abra a Projeção ICM e selecione o monitor correto.
3. Prepare os louvores na fila. Confira a prévia e projete a letra selecionada no telão. Teste avançar, voltar e limpar a projeção antes do culto.
4. Para enviar o telão a outro computador, abra **Ferramentas > VBOX Link - Enviar telão pela rede**. Selecione o monitor, interface de rede e qualidade HD ou Full HD. Inicie.
5. No VBOX Studio, use **Rede / ICM** para localizar o VBOX Link. Se não aparecer, use a URL SRT manual e confira a rede privada. O Link transmite somente vídeo; configure o áudio separadamente no VBOX.
6. Faça ensaio de imagem e áudio antes da transmissão. O FFmpeg precisa ter suporte a SRT e à captura de monitor.


## Projetos integrados da ICM Bambé

| Aplicativo | Função | Versão |
|---|---|---|
| [Projeção ICM Bambé](https://github.com/MARCIO41/lumina-worship-projecao-icm) | Letras, Bíblia, apresentações e telão | 86.0.9 + VBOX Link 1.0.3 |
| [VBOX Studio](https://github.com/MARCIO41/vbox-studio) | Mesa de corte, câmeras, overlays, gravação e transmissão | 1.0.5 |
| [PonteCam](https://github.com/MARCIO41/pontecam) | Celular como câmera por rede local, com receptor Windows | Android 3.6 / PC 3.5 |

## Como colaborar

Sugestões, relatos de falhas e propostas de melhoria são bem-vindos. Abra uma Issue com a versão utilizada, passos para reproduzir, resultado esperado e observado. Não inclua chaves de transmissão, senhas, endereços privados ou dados pessoais nos relatos.

Se tiver acesso ao código, contribuições podem ser propostas em uma branch separada e revisadas por pull request. A colaboração é voluntária; respeite os direitos dos conteúdos e das mídias utilizadas.
