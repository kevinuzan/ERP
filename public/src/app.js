// app.js

// --- CONFIGURAÇÕES BÁSICAS ---
const API_BASE_URL = '/api';
const TRANSACTION_API_URL = `${API_BASE_URL}/transactions`;
const SUMMARY_API_URL = `${API_BASE_URL}/summary`;
const MONTHLY_LIST_API_URL = `${API_BASE_URL}/transactions/monthly-list`;
const BREAKDOWN_API_URL = `${API_BASE_URL}/breakdown`; // Nova Rota para o Gráfico
const CLEAN_API_URL = `${API_BASE_URL}/data/clean?confirm=I_AM_SURE`;
const COTACAO_FIXA = 5.45;
const DISNEY_API_URL = `${API_BASE_URL}/disney`;
let currentDisplayDate = new Date();
let expenseChart = null; // Instância global para o gráfico Chart.js
let ultimasTransacoesGeral = []; // cache da última lista buscada, pra filtrar sem precisar refazer o fetch
let filtroCategoriaGeral = null; // categoria selecionada ao clicar numa fatia do gráfico (aba Geral)

// --- FUNÇÕES DE UTILIDADE E UI ---

/**
 * Substitui alert() e confirm() por notificação simples (Requisito do ambiente).
 */
function showNotification(message, isError = false) {
    const notificationContainer = document.getElementById('notification-container');
    const notification = document.createElement('div');

    // Classes Tailwind para notificação
    const baseClasses = "p-3 mb-3 rounded-lg shadow-md font-semibold text-sm transition-all duration-300 transform translate-y-0";
    const errorClasses = "bg-red-100 text-red-700 border border-red-400";
    const successClasses = "bg-green-100 text-green-700 border border-green-400";

    notification.className = isError ? `${baseClasses} ${errorClasses}` : `${baseClasses} ${successClasses}`;
    notification.textContent = message;

    notificationContainer.appendChild(notification);

    // Remove a notificação após 5 segundos
    setTimeout(() => {
        notification.classList.add('opacity-0');
        notification.addEventListener('transitionend', () => notification.remove());
    }, 5000);
}

/**
 * Cria a paleta de cores para o gráfico.
 */
function generateColors(count) {
    const colors = [
        '#EF4444', '#F97316', '#FBBF24', '#22C55E', '#3B82F6',
        '#6366F1', '#A855F7', '#EC4899', '#84DED3', '#78716C'
    ];
    let palette = [];
    for (let i = 0; i < count; i++) {
        palette.push(colors[i % colors.length]);
    }
    return palette;
}

/**
 * Ajusta as cores padrão do Chart.js (legenda, textos, linhas de grade) conforme o tema
 * claro/escuro ativo. Sem isso, no modo escuro a legenda e os textos do gráfico de pizza
 * ficavam escuros (cor padrão do Chart.js) sobre um fundo também escuro — quase ilegível.
 * Chamar isso ANTES de criar/recriar qualquer gráfico (e de novo ao trocar de tema).
 */
function aplicarTemaNosGraficos() {
    if (typeof Chart === 'undefined') return;
    const escuro = document.documentElement.classList.contains('dark');
    Chart.defaults.color = escuro ? '#cbd5e1' : '#374151';
    Chart.defaults.borderColor = escuro ? '#334155' : '#e5e7eb';
    if (Chart.defaults.plugins && Chart.defaults.plugins.legend && Chart.defaults.plugins.legend.labels) {
        Chart.defaults.plugins.legend.labels.color = escuro ? '#e2e8f0' : '#374151';
    }
}

/**
 * Formata um número para moeda brasileira (R$).
 */
function formatCurrency(value) {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value);
}

/**
 * Converte data do MongoDB (ISO 8601) para AAAA-MM-DD
 */
function formatDateForInput(dateString) {
    const date = new Date(dateString);
    // Formata para 'AAAA-MM-DD' em UTC para garantir que o input[type=date] exiba corretamente.
    return date.toISOString().substring(0, 10);
}

/**
 * Renderiza o gráfico de pizza de despesas.
 * @param {Array} breakdownData - Detalhamento das despesas por categoria.
 */
function renderPieChart(breakdownData) {
    const chartContainer = document.getElementById('chartContainer');
    chartContainer.innerHTML = '<canvas id="expenseChartCanvas"></canvas>';
    const ctx = document.getElementById('expenseChartCanvas').getContext('2d');

    if (expenseChart) {
        expenseChart.destroy();
    }

    if (breakdownData.length === 0) {
        chartContainer.innerHTML = '<p class="text-center text-gray-500 py-4">Nenhuma despesa para exibir no gráfico neste mês.</p>';
        return;
    }

    aplicarTemaNosGraficos();
    const backgroundColors = generateColors(breakdownData.length);

    expenseChart = new Chart(ctx, {
        type: 'pie',
        data: {
            labels: breakdownData.map(item => item.category),
            datasets: [{
                data: breakdownData.map(item => item.total),
                backgroundColor: backgroundColors,
                borderColor: document.documentElement.classList.contains('dark') ? '#1e293b' : '#ffffff',
                borderWidth: 2,
                hoverOffset: 10,
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            onClick: (evt, elements) => {
                if (elements.length > 0) {
                    filtrarPorCategoriaGeral(breakdownData[elements[0].index].category);
                }
            },
            onHover: (evt, elements) => {
                evt.native.target.style.cursor = elements.length > 0 ? 'pointer' : 'default';
            },
            plugins: {
                legend: { position: 'top' },
                tooltip: {
                    callbacks: {
                        label: function (context) {
                            let label = context.label || '';
                            if (context.parsed !== null) {
                                label += ': ' + formatCurrency(context.parsed);
                            }
                            return label;
                        }
                    }
                }
            }
        }
    });
}

// Clicar numa fatia do gráfico da aba Geral filtra o extrato abaixo por essa categoria.
// Clicar de novo na mesma categoria (ou no aviso do filtro) limpa o filtro.
function filtrarPorCategoriaGeral(categoria) {
    filtroCategoriaGeral = (filtroCategoriaGeral === categoria) ? null : categoria;
    aplicarFiltroTransacoesGeral();
}

function limparFiltroCategoriaGeral() {
    filtroCategoriaGeral = null;
    aplicarFiltroTransacoesGeral();
}

function aplicarFiltroTransacoesGeral() {
    const lista = filtroCategoriaGeral
        ? ultimasTransacoesGeral.filter(t => (t.category || 'Outros') === filtroCategoriaGeral)
        : ultimasTransacoesGeral;
    renderTransactionList(lista, !filtroCategoriaGeral);

    const aviso = document.getElementById('filtro-categoria-geral-aviso');
    if (aviso) {
        if (filtroCategoriaGeral) {
            document.getElementById('filtro-categoria-geral-texto').textContent =
                `Filtrando por: ${filtroCategoriaGeral}`;
            aviso.classList.remove('hidden');
        } else {
            aviso.classList.add('hidden');
        }
    }
}

/**
 * Atualiza o texto do filtro com o mês e ano atuais.
 */
function updateMonthDisplay(year, month) {
    const monthNames = [
        "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
        "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"
    ];
    document.getElementById('current-month-display').textContent =
        `${monthNames[month - 1]} / ${year}`;
}

/**
 * Renderiza os cards de resumo e a tabela de detalhamento.
 */
function renderSummary(summaryData, saldo) {
    const incomeData = summaryData.find(item => item.type === 'RECEITA');
    const expenseData = summaryData.find(item => item.type === 'DESPESA');

    const totalIncome = incomeData ? incomeData.total : 0;
    const totalExpense = expenseData ? expenseData.total : 0;

    const container = document.getElementById('summary-container');
    container.innerHTML = `
        <div class="summary-card bg-green-100 text-green-800 border-green-300">
            <h3 class="text-sm font-medium">📈 Entradas (Receita)</h3>
            <p class="text-xl font-bold">${formatCurrency(totalIncome)}</p>
        </div>
        <div class="summary-card bg-red-100 text-red-800 border-red-300">
            <h3 class="text-sm font-medium">📉 Gastos (Despesa)</h3>
            <p class="text-xl font-bold">${formatCurrency(totalExpense)}</p>
        </div>
        <div class="summary-card bg-blue-100 text-gray-800 border-blue-300">
            <h3 class="text-sm font-medium">⚖️ Sobra / Déficit</h3>
            <p class="text-xl font-bold ${saldo >= 0 ? 'text-green-600' : 'text-red-600'}">${formatCurrency(saldo)}</p>
        </div>
    `;

    // Renderiza a Tabela de Detalhes de Despesas (abaixo do gráfico, se houver)
    const tbody = document.querySelector('#expense-breakdown-table tbody');
    tbody.innerHTML = '';
    const breakdownList = expenseData ? expenseData.breakdown : [];

    if (breakdownList.length > 0) {
        // Mesma paleta usada no gráfico de pizza (mesma ordem), com uma bolinha colorida ao lado
        // de cada categoria — ajuda a ligar visualmente a fatia do gráfico à linha da tabela.
        const cores = generateColors(breakdownList.length);
        breakdownList.forEach((item, i) => {
            const row = tbody.insertRow();
            row.className = 'hover:bg-gray-50';
            const catCell = row.insertCell(0);
            catCell.classList.add('px-3', 'py-2', 'text-sm');
            catCell.innerHTML = `<span class="inline-block w-2.5 h-2.5 rounded-full mr-2 align-middle" style="background-color:${cores[i]}"></span><span class="align-middle">${item.category}</span>`;
            const totalCell = row.insertCell(1);
            totalCell.textContent = formatCurrency(item.total);
            totalCell.classList.add('text-right', 'px-3', 'py-2', 'text-sm', 'font-semibold');
        });
    } else {
        tbody.innerHTML = '<tr><td colspan="2" class="text-center text-gray-500">Nenhum gasto registrado no mês.</td></tr>';
    }
}


// 1. ADICIONE ESTA FUNÇÃO NO TOPO DO APP.JS
function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding)
        .replace(/\-/g, '+')
        .replace(/_/g, '/');

    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);

    for (let i = 0; i < rawData.length; ++i) {
        outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
}

// 2. AGORA A FUNÇÃO INITPUSH (COMO DISCUTIMOS)
async function initPush() {
    try {
        if (!('serviceWorker' in navigator)) return;

        // 1. PEDIR PERMISSÃO EXPLICITAMENTE
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
            console.error("Permissão de notificação negada pelo usuário.");
            return;
        }

        const registration = await navigator.serviceWorker.ready;

        // 2. LIMPEZA (Opcional mas recomendado)
        const currentSub = await registration.pushManager.getSubscription();
        if (currentSub) await currentSub.unsubscribe();

        // 3. REGISTRO (Use sua chave VAPID pública aqui)
        const publicKey = 'BKU-RnXVzU2Ugxo7vk_Wh9dxY1fFE8A1M4cQEIMeDlY3dITozNxQrcA1uiuYvMSKxo4quovM-pD4sn5IIhpV71w'.trim();
        const convertedKey = urlBase64ToUint8Array(publicKey);

        const subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: convertedKey
        });

        console.log("✅ Assinatura obtida!");

        await fetch('/api/subscribe', {
            method: 'POST',
            body: JSON.stringify(subscription),
            headers: { 'Content-Type': 'application/json' }
        });

        console.log("✅ Agora sim! Navegador inscrito.");
    } catch (err) {
        console.error("❌ Erro fatal no Push:", err);
    }
}
// async function initPush() {
//     try {
//         console.log("A")
//         if (!('serviceWorker' in navigator)) return;

//         console.log("B")
//         const registration = await navigator.serviceWorker.ready;

//         // Limpeza de assinatura antiga para evitar o AbortError
//         const existingSub = await registration.pushManager.getSubscription();
//         if (existingSub) await existingSub.unsubscribe();
//         console.log("C")

//         const publicKey = 'BKU-RnXVzU2Ugxo7vk_Wh9dxY1fFE8A1M4cQEIMeDlY3dITozNxQrcA1uiuYvMSKxo4quovM-pD4sn5IIhpV71w'; // <--- COLOQUE A CHAVE GERADA AQUI
//         const convertedKey = urlBase64ToUint8Array(publicKey);

//         console.log("D")
//         const subscription = await registration.pushManager.subscribe({
//             userVisibleOnly: true,
//             applicationServerKey: convertedKey
//         });

//         console.log("E")
//         await fetch('/api/subscribe', {
//             method: 'POST',
//             body: JSON.stringify(subscription),
//             headers: { 'Content-Type': 'application/json' }
//         });

//         console.log("F")
//         console.log("✅ Agora sim! Navegador inscrito.");
//     } catch (err) {
//         console.error("❌ Erro fatal no Push:", err);
//     }
// }

// 3. CHAME A FUNÇÃO
initPush().catch(err => console.error(err));

let indCurrentDate = new Date();
indCurrentDate.setDate(1);
let indDataCache = [];
let indFilteredCache = []; // dados já filtrados por Dono/Categoria (os selects), antes do clique no gráfico
let filtroCategoriaIndClique = null; // categoria selecionada ao clicar numa fatia do gráfico (aba Individual) — assim como na aba Geral, isso filtra só o extrato de baixo, sem mexer no gráfico/tabela de categorias

// Abrir Modal e preencher os dados atuais
// Gasto aberto no modal de edição (usado pra decidir se o campo "Parcelar" aparece)
let indEditItem = null;

// Mostra o campo "Parcelar em" só se o gasto NÃO é parcela. Reavalia a cada letra da descrição: se o
// "(1/6)" for apagado da descrição, o gasto deixa de parecer parcelado e dá pra parcelar na mesma edição.
function atualizarCampoParcelas() {
    const campo = document.getElementById('edit-ind-installments-wrap');
    if (!campo || !indEditItem) return;
    const descricao = document.getElementById('edit-ind-desc').value;
    const jaEParcela = (indEditItem.parcelaTotal > 1) || /\(\d+\/\d+\)\s*$/.test(descricao);
    campo.classList.toggle('hidden', jaEParcela);
    if (jaEParcela) document.getElementById('edit-ind-installments').value = 1;
}

function openEditInd(id) {
    const item = indDataCache.find(i => i._id === id);
    if (!item) return;

    document.getElementById('edit-ind-id').value = item._id;
    document.getElementById('edit-ind-desc').value = item.description;
    document.getElementById('edit-ind-value').value = item.value;
    document.getElementById('edit-ind-owner').value = item.owner;

    // NOVO: Preencher a categoria no modal
    document.getElementById('edit-ind-category').value = item.category || "Outros";

    // Ajusta a data (usa a data real da compra quando existir, não o dia 1 de referência)
    const dateObj = new Date(item.dataCompra || item.date);
    document.getElementById('ind-date').value = dateObj.toISOString().split('T')[0];

    document.getElementById('edit-ind-date').value = dateObj.toISOString().split('T')[0];

    // "Parcelar": só faz sentido num gasto que ainda não é parcela de uma compra parcelada
    indEditItem = item;
    document.getElementById('edit-ind-installments').value = 1;
    atualizarCampoParcelas();

    document.getElementById('modal-edit-ind').classList.remove('hidden');
}

// Parcelas novas têm parcelaTotal; as antigas só têm "(2/10)" no fim da descrição.
function ehGastoParcelado(item) {
    return (item.parcelaTotal > 1) || /\(\d+\/\d+\)\s*$/.test(item.description || '');
}

// Salvar a edição com a categoria
async function saveIndEdit() {
    const id = document.getElementById('edit-ind-id').value;

    const payload = {
        description: document.getElementById('edit-ind-desc').value,
        value: parseFloat(document.getElementById('edit-ind-value').value),
        owner: document.getElementById('edit-ind-owner').value,
        category: document.getElementById('edit-ind-category').value, // PEGA A CATEGORIA EDITADA
        date: document.getElementById('edit-ind-date').value
    };

    try {
        const response = await fetch(`/api/individual/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
            // Se pediu parcelas, o valor editado é o TOTAL da compra: divide em N parcelas mensais
            const parcelas = parseInt(document.getElementById('edit-ind-installments').value) || 1;
            const campoParcelas = document.getElementById('edit-ind-installments-wrap');
            const parcelavel = campoParcelas && !campoParcelas.classList.contains('hidden');
            if (parcelavel && parcelas > 1) {
                const respParcelar = await fetch(`/api/individual/${id}/parcelar`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ parcelas })
                });
                if (!respParcelar.ok) {
                    showNotification("Gasto salvo, mas não consegui parcelar.", true);
                    closeIndModal();
                    loadIndividualData();
                    return;
                }
                closeIndModal();
                showNotification(`Gasto dividido em ${parcelas} parcelas!`);
            } else {
                closeIndModal();
                showNotification("Gasto atualizado com sucesso!");
            }
            loadIndividualData(); // Recarrega a tabela e os cards
        }
    } catch (err) {
        console.error("Erro ao editar:", err);
    }
}

function closeIndModal() {
    document.getElementById('modal-edit-ind').classList.add('hidden');
}

let disneyChart = null;
let allDisneyData = [];
async function loadDisneyData() {

    document.getElementById('disney-date').value = new Date().toISOString().split('T')[0];
    try {
        const res = await fetch(DISNEY_API_URL);
        allDisneyData = await res.json();
        filterDisneyDisplay(); // Chama a função que renderiza tabela e gráfico
    } catch (err) {
        console.error("Erro ao carregar dados Disney:", err);
    }
}
// Cores padrão do seu sistema para manter a identidade
const chartColors = ['#2563eb', '#3b82f6', '#60a5fa', '#93c5fd', '#bfdbfe', '#dbeafe'];

function filterDisneyDisplay() {
    const filter = document.getElementById('filter-disney-responsible').value;

    // Filtro dos dados
    const filteredData = filter === 'Todos'
        ? allDisneyData
        : allDisneyData.filter(item => item.responsible === filter);

    const categoryTotals = {};
    const userTotals = { "Kevin": 0, "Any": 0, "Conjunto": 0, "Maria Vitoria": 0 };
    let sumUSD = 0;
    let sumBRL = 0;
    let totalGeneralBRL = 0;

    // Tabela Principal de Gastos
    const tbody = document.querySelector('#disney-table tbody');
    tbody.innerHTML = '';

    filteredData.forEach(item => {
        // Acumular totais para os cards superiores
        if (item.originalCurrency === 'USD') sumUSD += item.originalValue;
        if (item.originalCurrency === 'BRL') sumBRL += item.originalValue;
        totalGeneralBRL += item.valueBRL;

        // Acumular categorias (usado para gráfico e tabela lateral)
        categoryTotals[item.category] = (categoryTotals[item.category] || 0) + item.valueBRL;

        // Acumular por usuário (usado para os cards de resumo por pessoa)
        if (userTotals.hasOwnProperty(item.responsible)) {
            userTotals[item.responsible] += item.valueBRL;
        }

        const row = tbody.insertRow();
        row.innerHTML = `
            <td class="p-4 text-gray-500">${new Date(item.date).toLocaleDateString('pt-BR')}</td>
            <td class="p-4 font-bold text-gray-800">${item.description}</td>
            <td class="p-4"><span class="text-blue-600 font-bold text-xs uppercase">${item.responsible}</span></td>
            <td class="p-4 text-xs text-gray-500 uppercase font-semibold">${item.category}</td>
            <td class="p-4 text-right font-mono text-green-600 font-bold">US$ ${item.valueUSD.toFixed(2)}</td>
            <td class="p-4 text-right font-mono text-blue-800 font-bold">R$ ${item.valueBRL.toFixed(2)}</td>
            <td class="p-4 text-center space-x-2">
                <button onclick="editDisneyExpense('${item._id}')" class="text-blue-500">✏️</button>
                <button onclick="deleteDisneyExpense('${item._id}')" class="text-red-500 font-bold">✕</button>
            </td>
        `;
    });

    // 1. Atualiza Cards de Totais
    document.getElementById('total-disney-only-usd').textContent = `US$ ${sumUSD.toFixed(2)}`;
    document.getElementById('total-disney-only-brl').textContent = `R$ ${sumBRL.toFixed(2)}`;
    document.getElementById('total-disney-general-brl').textContent = `R$ ${totalGeneralBRL.toFixed(2)}`;

    // 2. Atualiza Tabela Lateral de Categorias
    renderDisneyCategoryTable(categoryTotals);

    // 3. Atualiza Resumo por Usuário
    renderDisneyUserSummary(userTotals);

    // 4. Atualiza Gráfico de Pizza
    updateDisneyPieChart(categoryTotals);
}

function renderDisneyCategoryTable(totals) {
    const tbody = document.getElementById('disney-category-body');
    tbody.innerHTML = '';

    // Ordenar categorias do maior para o menor gasto
    const sorted = Object.entries(totals).sort((a, b) => b[1] - a[1]);

    sorted.forEach(([cat, val]) => {
        const row = tbody.insertRow();
        row.innerHTML = `
            <td class="px-3 py-2 text-left font-medium text-gray-700">${cat}</td>
            <td class="px-3 py-2 text-right font-mono font-bold text-gray-900">R$ ${val.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</td>
        `;
    });
}

function updateDisneyPieChart(totals) {
    const ctx = document.getElementById('disney-chart-canvas').getContext('2d');
    if (disneyChart) disneyChart.destroy();

    disneyChart = new Chart(ctx, {
        type: 'pie', // Alterado para Pizza
        data: {
            labels: Object.keys(totals),
            datasets: [{
                data: Object.values(totals),
                backgroundColor: ['#FBBF24', '#3B82F6', '#EF4444', '#10B981', '#8B5CF6', '#EC4899'],
                borderWidth: 1
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    position: 'bottom',
                    labels: { boxWidth: 12, font: { size: 10 } }
                }
            }
        }
    });
}

function renderDisneyUserSummary(totals) {
    const container = document.getElementById('disney-user-summary');
    container.innerHTML = '';

    Object.entries(totals).forEach(([user, total]) => {
        const div = document.createElement('div');
        div.className = "flex justify-between items-center p-3 bg-gray-50 rounded-xl border border-gray-100";
        div.innerHTML = `
            <div class="flex items-center gap-3">
                <div class="w-2 h-2 rounded-full bg-blue-600"></div>
                <span class="text-sm font-bold text-gray-700">${user}</span>
            </div>
            <div class="text-right">
                <p class="text-xs text-gray-400 uppercase font-bold">Total Gasto (R$)</p>
                <p class="text-sm font-mono font-bold text-blue-700">R$ ${total.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</p>
            </div>
        `;
        container.appendChild(div);
    });
}

// Salvar / Atualizar
document.getElementById('disney-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('disney-edit-id').value;
    const value = parseFloat(document.getElementById('disney-value').value);
    const currency = document.getElementById('disney-currency').value;

    const data = {
        date: document.getElementById('disney-date').value,
        description: document.getElementById('disney-desc').value,
        responsible: document.getElementById('disney-responsible').value,
        category: document.getElementById('disney-category').value,
        originalValue: value,
        originalCurrency: currency,
        valueUSD: currency === 'USD' ? value : value / COTACAO_FIXA,
        valueBRL: currency === 'BRL' ? value : value * COTACAO_FIXA
    };

    const method = id ? 'PUT' : 'POST';
    const url = id ? `${DISNEY_API_URL}/${id}` : DISNEY_API_URL;

    await fetch(url, {
        method: method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
    });
    cancelDisneyEdit();
    loadDisneyData();
});

// Função para abrir o modal e carregar os dados
async function editDisneyExpense(id) {
    const res = await fetch(DISNEY_API_URL);
    const items = await res.json();
    const item = items.find(i => i._id === id);

    if (item) {
        document.getElementById('modal-disney-id').value = item._id;
        document.getElementById('modal-disney-date').value = item.date.split('T')[0];
        document.getElementById('modal-disney-desc').value = item.description;
        document.getElementById('modal-disney-value').value = item.originalValue;
        document.getElementById('modal-disney-currency').value = item.originalCurrency;
        document.getElementById('modal-disney-responsible').value = item.responsible;
        document.getElementById('modal-disney-category').value = item.category;

        document.getElementById('disney-modal').classList.remove('hidden');
    }
}

// Fechar Modal
function closeDisneyModal() {
    document.getElementById('disney-modal').classList.add('hidden');
    document.getElementById('disney-modal-form').reset();
}

// Lógica de envio do FORMULÁRIO DO MODAL
document.getElementById('disney-modal-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('modal-disney-id').value;
    const value = parseFloat(document.getElementById('modal-disney-value').value);
    const currency = document.getElementById('modal-disney-currency').value;

    const data = {
        date: document.getElementById('modal-disney-date').value,
        description: document.getElementById('modal-disney-desc').value,
        responsible: document.getElementById('modal-disney-responsible').value,
        category: document.getElementById('modal-disney-category').value,
        originalValue: value,
        originalCurrency: currency,
        valueUSD: currency === 'USD' ? value : value / COTACAO_FIXA,
        valueBRL: currency === 'BRL' ? value : value * COTACAO_FIXA
    };

    try {
        const response = await fetch(`${DISNEY_API_URL}/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });

        if (response.ok) {
            closeDisneyModal();
            loadDisneyData(); // Recarrega a tabela e os totais
            showNotification("Gasto atualizado com sucesso!");
        }
    } catch (err) {
        showNotification("Erro ao atualizar gasto.", true);
    }
});

function cancelDisneyEdit() {
    document.getElementById('disney-form').reset();
    document.getElementById('disney-edit-id').value = "";
    document.getElementById('disney-form-title').textContent = "Nova Compra Disney";
    document.getElementById('disney-submit-btn').textContent = "Salvar";
    document.getElementById('disney-submit-btn').classList.replace('bg-orange-500', 'bg-blue-600');
    document.getElementById('disney-cancel-btn').classList.add('hidden');
}

async function deleteDisneyExpense(id) {
    if (confirm("Deseja excluir este gasto da Disney?")) {
        await fetch(`${DISNEY_API_URL}/${id}`, { method: 'DELETE' });
        loadDisneyData();
    }
}

let consorcioChart = null;
// Função para alternar entre Gráfico e Tabela
function toggleConsorcioView(view) {
    const chartContainer = document.getElementById('consorcio-chart-container');
    const tableContainer = document.getElementById('consorcio-table-container');
    const btnChart = document.getElementById('btn-view-chart');
    const btnTable = document.getElementById('btn-view-table');

    if (view === 'chart') {
        chartContainer.classList.remove('hidden');
        tableContainer.classList.add('hidden');
        btnChart.className = "py-1 px-4 rounded-md text-xs font-bold transition-all bg-white shadow-sm text-blue-600";
        btnTable.className = "py-1 px-4 rounded-md text-xs font-bold transition-all text-gray-500";
    } else {
        chartContainer.classList.add('hidden');
        tableContainer.classList.remove('hidden');
        btnTable.className = "py-1 px-4 rounded-md text-xs font-bold transition-all bg-white shadow-sm text-blue-600";
        btnChart.className = "py-1 px-4 rounded-md text-xs font-bold transition-all text-gray-500";
    }
}
// 1. Quando mudar a % do Ágio, calcula o valor em R$ do Ágio
function atualizarAgioPorPercentual() {
    const elValorCarta = document.getElementById('cons-valor-carta');
    const elPercent = document.getElementById('cons-percent-venda');
    const elAgioRes = document.getElementById('cons-venda-agio');

    if (!elValorCarta || !elPercent || !elAgioRes) return;

    const valorCarta = parseFloat(elValorCarta.value) || 55042.60;
    const percent = parseFloat(elPercent.value) / 100;
    const novoAgio = valorCarta * percent;

    elAgioRes.value = novoAgio.toFixed(2);

    // Atualiza o label visual do %
    const label = document.getElementById('label-percent-venda');
    if (label) label.innerText = (percent * 100).toFixed(1) + "%";

    // Recalcula a comissão baseada no NOVO ágio e depois roda a simulação
    executarCalculosEmCadeia();
}

// 2. Quando mudar a % da Comissão, calcula o valor em R$ da Comissão
function atualizarComissaoPorPercentual() {
    const elAgio = document.getElementById('cons-venda-agio');
    const elPercentCom = document.getElementById('cons-percent-comissao');
    const elValorCom = document.getElementById('cons-valor-comissao');

    if (!elAgio || !elPercentCom || !elValorCom) return;

    const vendaAgio = parseFloat(elAgio.value) || 0;
    const percentComissao = parseFloat(elPercentCom.value) / 100;

    const valorComissao = vendaAgio * percentComissao;
    elValorCom.value = valorComissao.toFixed(2);

    // Roda a simulação
    calcularSimulacaoReal();
}

// 3. Função auxiliar para evitar o loop infinito
// Chamada quando o Ágio muda, pois a comissão depende do valor do ágio
function executarCalculosEmCadeia() {
    // Primeiro atualiza a comissão (valor R$) baseado no ágio atual
    const vendaAgio = parseFloat(document.getElementById('cons-venda-agio').value) || 0;
    const percentComissao = parseFloat(document.getElementById('cons-percent-comissao').value) / 100;
    const valorComissao = vendaAgio * percentComissao;

    document.getElementById('cons-valor-comissao').value = valorComissao.toFixed(2);

    // Depois roda a simulação final
    calcularSimulacaoReal();
}
// Ajuste na função principal para considerar o Valor Total
function calcularSimulacaoReal() {
    const mesContemplacao = parseInt(document.getElementById('cons-mes-contemplacao').value);
    const parcelaPre = parseFloat(document.getElementById('cons-parcela-pre').value);
    const parcelaPos = parseFloat(document.getElementById('cons-parcela-pos').value);
    const lance = parseFloat(document.getElementById('cons-lance').value);
    const vendaAgio = parseFloat(document.getElementById('cons-venda-agio').value);

    // Investimento Inicial (Lance + Parcelas até contemplar)
    // Se contemplou no mês 1, você pagou Lance + 1 Parcela Pré
    const custoAquisicao = lance + (mesContemplacao * parcelaPre);
    // NOVO: Valor da Comissão
    const valorComissao = parseFloat(document.getElementById('cons-valor-comissao').value) || 0;
    const tbody = document.getElementById('consorcio-table-body');
    tbody.innerHTML = '';

    let mesesLabels = [];
    let lucroPorMes = [];
    let lucroPorMes2 = [];

    for (let m = 0; m <= 24; m++) {
        // Custo acumulado das parcelas após a contemplação
        let custoManutencaoPos = m * parcelaPos;

        // TOTAL INVESTIDO ATÉ O MÊS ATUAL
        let totalInvestidoAcumulado = custoAquisicao + custoManutencaoPos;

        // LUCRO LÍQUIDO = Valor da Venda - Tudo o que saiu do bolso
        let lucroLiquido = vendaAgio - totalInvestidoAcumulado - valorComissao;

        let roi = (lucroLiquido / totalInvestidoAcumulado) * 100;

        mesesLabels.push(m === 0 ? "Venda Imediata" : `+${m} m`);
        lucroPorMes.push(lucroLiquido.toFixed(2));

        let lucroLiquido2 = vendaAgio - totalInvestidoAcumulado - valorComissao;
        lucroPorMes2.push(lucroLiquido2.toFixed(2));
        const corTexto = lucroLiquido >= 0 ? "text-green-600" : "text-red-600";

        const row = `
            <tr class="border-b border-gray-50">
                <td class="py-3 text-gray-500 font-medium">${m === 0 ? "Venda Imediata" : "Após " + m + " meses"}</td>
                <td class="py-3 text-right text-gray-900">R$ ${totalInvestidoAcumulado.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</td>
                <td class="py-3 text-right text-gray-400">R$ ${custoManutencaoPos.toLocaleString('pt-BR')}</td>
                <td class="py-3 text-right ${corTexto} font-bold">R$ ${lucroLiquido.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</td>
                <td class="py-3 text-right ${corTexto}">${roi.toFixed(1)}%</td>
            </tr>
        `;
        tbody.innerHTML += row;
    }
    const lucroHoje = parseFloat(lucroPorMes2[0]);
    // Ponto de Equilíbrio (Break-even)
    const mesPrejuizo = lucroPorMes.findIndex(l => parseFloat(l) < 0);
    const alertaEl = document.getElementById('cons-alerta-tempo');

    if (mesPrejuizo !== -1) {
        alertaEl.innerText = `⚠️ Atenção: Se não vender em ${mesPrejuizo} meses após contemplar, você começa a perder dinheiro.`;
        alertaEl.className = "mt-2 text-sm font-bold text-red-600 bg-red-50 p-2 rounded";
    } else {
        alertaEl.innerText = `✅ Operação segura: O ágio cobre os custos por mais de 2 anos.`;
        alertaEl.className = "mt-2 text-sm font-bold text-green-600 bg-green-50 p-2 rounded";
    }
    // Atualiza os cards de resumo e o gráfico como antes
    document.getElementById('cons-invest-inicial').innerText = custoAquisicao.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    document.getElementById('cons-feedback-lucro').innerText = lucroHoje.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    renderizarGraficoConsorcio(mesesLabels, lucroPorMes);
}
// Reutilizando a função de gráfico anterior com melhorias
function renderizarGraficoConsorcio(labels, dataLucro) {
    const ctx = document.getElementById('consorcioChart').getContext('2d');
    if (window.consorcioChartInstance) window.consorcioChartInstance.destroy();

    window.consorcioChartInstance = new Chart(ctx, {
        type: 'line',
        data: {
            labels: labels,
            datasets: [{
                label: 'Lucro Líquido na Venda (R$)',
                data: dataLucro,
                borderColor: '#10b981',
                backgroundColor: 'rgba(16, 185, 129, 0.1)',
                fill: true,
                pointRadius: 5,
                pointHoverRadius: 8
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            scales: {
                y: {
                    beginAtZero: false,
                    grid: { color: '#e5e7eb' }
                }
            },
            plugins: {
                tooltip: {
                    callbacks: {
                        label: (context) => `Lucro se vender: R$ ${parseFloat(context.raw).toLocaleString('pt-BR')}`
                    }
                }
            }
        }
    });
}


/* ==========================================================
   ABA ESTATÍSTICAS
   ========================================================== */
const MESES_CURTOS = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
const CORES_STATS = ['#3b82f6', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#64748b', '#84cc16'];
let statsDados = null;
const statsCharts = {};

function rotuloMesCurto(m) {
    return `${MESES_CURTOS[m.mes - 1]}/${String(m.ano).slice(2)}`;
}

function destruirGraficoStats(nome) {
    if (statsCharts[nome]) {
        statsCharts[nome].destroy();
        delete statsCharts[nome];
    }
}

async function carregarEstatisticas() {
    const loading = document.getElementById('stats-loading');
    const erro = document.getElementById('stats-erro');
    const conteudo = document.getElementById('stats-conteudo');
    const meses = document.getElementById('stats-periodo').value;
    loading.classList.remove('hidden');
    erro.classList.add('hidden');
    try {
        const resp = await fetch(`/api/estatisticas?meses=${encodeURIComponent(meses)}`);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        statsDados = await resp.json();
        conteudo.classList.remove('hidden');
        renderEstatisticas();
    } catch (e) {
        console.error('Erro ao carregar estatísticas:', e);
        conteudo.classList.add('hidden');
        erro.textContent = 'Não consegui carregar as estatísticas agora. Tente de novo em instantes.';
        erro.classList.remove('hidden');
    } finally {
        loading.classList.add('hidden');
    }
}

function renderEstatisticas() {
    if (!statsDados || typeof Chart === 'undefined') return;
    aplicarTemaNosGraficos();
    const meses = statsDados.meses;
    const escuro = document.documentElement.classList.contains('dark');
    const fmtEixo = (v) => 'R$ ' + (Math.abs(v) >= 1000 ? (v / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' mil' : v);
    const tooltipMoeda = { callbacks: { label: (c) => `${c.dataset.label}: ${formatCurrency(c.parsed.y ?? c.parsed.x)}` } };
    const labels = meses.map(rotuloMesCurto);

    // Só considera nas médias os meses que já têm algum movimento (evita puxar a média pra baixo com meses vazios)
    const comMovimento = meses.filter(m => m.receitas > 0 || m.despesas > 0);
    const media = (lista, campo) => lista.length ? lista.reduce((s, m) => s + m[campo], 0) / lista.length : 0;
    const comFatura = meses.filter(m => m.fatura > 0);
    const saldoMedio = media(comMovimento, 'saldo');
    document.getElementById('stats-card-receita').textContent = formatCurrency(media(comMovimento, 'receitas'));
    document.getElementById('stats-card-despesa').textContent = formatCurrency(media(comMovimento, 'despesas'));
    document.getElementById('stats-card-fatura').textContent = formatCurrency(media(comFatura, 'fatura'));
    const cardSaldo = document.getElementById('stats-card-saldo');
    cardSaldo.textContent = formatCurrency(saldoMedio);
    cardSaldo.classList.toggle('text-red-600', saldoMedio < 0);
    cardSaldo.classList.toggle('text-green-600', saldoMedio >= 0);

    // 1) Receitas x despesas (barras) + saldo (linha)
    destruirGraficoStats('fluxo');
    statsCharts.fluxo = new Chart(document.getElementById('stats-chart-fluxo'), {
        type: 'bar',
        data: {
            labels,
            datasets: [
                { type: 'bar', label: 'Receitas', data: meses.map(m => m.receitas), backgroundColor: '#10b981', borderRadius: 4 },
                { type: 'bar', label: 'Despesas', data: meses.map(m => m.despesas), backgroundColor: '#ef4444', borderRadius: 4 },
                { type: 'line', label: 'Saldo', data: meses.map(m => m.saldo), borderColor: '#3b82f6', backgroundColor: '#3b82f6', tension: 0.3, pointRadius: 3 },
            ],
        },
        options: {
            responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: { tooltip: tooltipMoeda },
            scales: { y: { ticks: { callback: fmtEixo } } },
        },
    });

    // 2) Fatura do cartão (Fatura Unique) x total lançado no Individual
    destruirGraficoStats('cartao');
    statsCharts.cartao = new Chart(document.getElementById('stats-chart-cartao'), {
        type: 'bar',
        data: {
            labels,
            datasets: [
                { type: 'bar', label: 'Fatura Unique (Geral)', data: meses.map(m => m.fatura), backgroundColor: '#3b82f6', borderRadius: 4 },
                { type: 'line', label: 'Lançado no Individual', data: meses.map(m => m.individual), borderColor: '#f59e0b', backgroundColor: '#f59e0b', tension: 0.3, pointRadius: 3 },
            ],
        },
        options: {
            responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: { tooltip: tooltipMoeda },
            scales: { y: { beginAtZero: true, ticks: { callback: fmtEixo } } },
        },
    });

    // 3) Seletor de mês das categorias
    const select = document.getElementById('stats-mes-select');
    const anterior = select.value;
    select.innerHTML = '';
    [...meses].reverse().forEach(m => {
        const opt = document.createElement('option');
        opt.value = m.chave;
        opt.textContent = `${MESES_PDF[m.mes - 1]} de ${m.ano}`;
        select.appendChild(opt);
    });
    select.value = [...select.options].some(o => o.value === anterior) ? anterior : statsDados.mesAtual;
    if (!select.value && select.options.length) select.selectedIndex = 0;
    renderEstatisticasCategorias();

    // 4) Evolução por categoria (barras empilhadas, top 6 + Demais)
    const totaisCat = {};
    meses.forEach(m => Object.entries(m.porCategoria).forEach(([c, v]) => { totaisCat[c] = (totaisCat[c] || 0) + v; }));
    const top = Object.entries(totaisCat).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([c]) => c);
    const datasets = top.map((cat, i) => ({
        label: cat,
        data: meses.map(m => m.porCategoria[cat] || 0),
        backgroundColor: CORES_STATS[i % CORES_STATS.length],
    }));
    const demais = meses.map(m => Object.entries(m.porCategoria).filter(([c]) => !top.includes(c)).reduce((s, [, v]) => s + v, 0));
    if (demais.some(v => v > 0)) datasets.push({ label: 'Demais', data: demais, backgroundColor: escuro ? '#475569' : '#cbd5e1' });
    destruirGraficoStats('evolucao');
    statsCharts.evolucao = new Chart(document.getElementById('stats-chart-evolucao'), {
        type: 'bar',
        data: { labels, datasets },
        options: {
            responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: { tooltip: tooltipMoeda },
            scales: { x: { stacked: true }, y: { stacked: true, ticks: { callback: fmtEixo } } },
        },
    });
}

// Barras horizontais com as categorias do mês escolhido + lista com valor e %
function renderEstatisticasCategorias() {
    if (!statsDados || typeof Chart === 'undefined') return;
    const chave = document.getElementById('stats-mes-select').value;
    const mes = statsDados.meses.find(m => m.chave === chave);
    const wrap = document.getElementById('stats-cat-wrap');
    const resumo = document.getElementById('stats-cat-resumo');
    destruirGraficoStats('cat');
    if (!mes) { wrap.innerHTML = '<canvas id="stats-chart-cat"></canvas>'; resumo.innerHTML = ''; return; }

    const itens = Object.entries(mes.porCategoria).sort((a, b) => b[1] - a[1]);
    const total = itens.reduce((s, [, v]) => s + v, 0);
    if (itens.length === 0) {
        wrap.style.height = '';
        wrap.innerHTML = '<p class="text-center text-gray-500 py-6">Nenhum gasto lançado na aba Individual neste mês.</p><canvas id="stats-chart-cat" class="hidden"></canvas>';
        resumo.innerHTML = '';
        return;
    }
    wrap.innerHTML = '<canvas id="stats-chart-cat"></canvas>';
    wrap.style.height = `${Math.max(180, itens.length * 34 + 40)}px`;
    statsCharts.cat = new Chart(document.getElementById('stats-chart-cat'), {
        type: 'bar',
        data: {
            labels: itens.map(([c]) => c),
            datasets: [{ label: 'Gasto', data: itens.map(([, v]) => v), backgroundColor: itens.map((_, i) => CORES_STATS[i % CORES_STATS.length]), borderRadius: 4 }],
        },
        options: {
            indexAxis: 'y',
            responsive: true, maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: { callbacks: { label: (c) => `${formatCurrency(c.parsed.x)} (${(c.parsed.x / total * 100).toFixed(1).replace('.', ',')}%)` } },
            },
            scales: { x: { ticks: { callback: (v) => 'R$ ' + v } } },
        },
    });

    const donos = Object.entries(mes.porDono).sort((a, b) => b[1] - a[1])
        .map(([d, v]) => `<span class="inline-block mr-4"><b>${d}:</b> ${formatCurrency(v)}</span>`).join('');
    const [catTop, valTop] = itens[0];
    resumo.innerHTML = `
        <p class="mb-2">Total do mês: <b>${formatCurrency(total)}</b>. A categoria que mais pesou foi <b>${catTop}</b>, com ${formatCurrency(valTop)} (${(valTop / total * 100).toFixed(1).replace('.', ',')}%).</p>
        <p class="text-gray-500">${donos}</p>`;
}

function switchTab(tab) {
    const mainTab = document.getElementById('tab-main');
    const indTab = document.getElementById('tab-individual');
    const btnMain = document.getElementById('btn-tab-main');
    const btnInd = document.getElementById('btn-tab-individual');
    const statsTab = document.getElementById('tab-stats');
    const btnStats = document.getElementById('btn-tab-stats');

    // Classes para o botão ATIVO
    const activeClasses = ['bg-blue-600', 'text-white', 'shadow-md'];
    // Classes para o botão INATIVO
    const inactiveClasses = ['text-gray-500', 'hover:bg-gray-100'];

    // Aba Estatísticas: esconde as outras duas e cuida só dela.
    if (tab === 'stats') {
        mainTab.classList.add('hidden');
        indTab.classList.add('hidden');
        statsTab.classList.remove('hidden');
        btnStats.classList.add(...activeClasses);
        btnStats.classList.remove(...inactiveClasses);
        for (const b of [btnMain, btnInd]) {
            b.classList.add(...inactiveClasses);
            b.classList.remove(...activeClasses);
        }
        carregarEstatisticas();
        return;
    }
    if (statsTab) statsTab.classList.add('hidden');
    if (btnStats) {
        btnStats.classList.add(...inactiveClasses);
        btnStats.classList.remove(...activeClasses);
    }

    if (tab === 'individual') {
        // Exibir conteúdo
        mainTab.classList.add('hidden');
        indTab.classList.remove('hidden');

        // Estilizar botões
        btnInd.classList.add(...activeClasses);
        btnInd.classList.remove(...inactiveClasses);

        btnMain.classList.add(...inactiveClasses);
        btnMain.classList.remove(...activeClasses);

        // Checa o status da fatura ANTES de carregar os dados: se o modo "próximo mês" estiver
        // ativo, checarStatusFatura já ajusta o mês sendo exibido antes de buscar os lançamentos —
        // pra não carregar o mês errado e só depois trocar.
        if (typeof checarStatusFatura === 'function') {
            checarStatusFatura().then(() => {
                if (typeof loadIndividualData === 'function') {
                    loadIndividualData();
                }
            });
        } else if (typeof loadIndividualData === 'function') {
            loadIndividualData();
        }
    } else {
        // 'main' (Geral) é o padrão
        mainTab.classList.remove('hidden');
        indTab.classList.add('hidden');

        btnMain.classList.add(...activeClasses);
        btnMain.classList.remove(...inactiveClasses);

        btnInd.classList.add(...inactiveClasses);
        btnInd.classList.remove(...activeClasses);
    }
}

/* ==========================================================
   TEMA CLARO/ESCURO
   ========================================================== */
function toggleTheme() {
    const html = document.documentElement;
    const escuroAgora = html.classList.toggle('dark');
    localStorage.setItem('theme', escuroAgora ? 'dark' : 'light');
    const icone = document.getElementById('theme-toggle-icon');
    if (icone) icone.textContent = escuroAgora ? '☀️' : '🌙';

    // O Chart.js desenha o texto da legenda/tooltip num <canvas> (bitmap), então trocar a
    // classe "dark" no HTML não redesenha isso sozinho — precisa recriar o gráfico visível
    // pra legenda não continuar com a cor do tema anterior.
    aplicarTemaNosGraficos();
    const abaStats = document.getElementById('tab-stats');
    if (abaStats && !abaStats.classList.contains('hidden')) {
        renderEstatisticas();
        return;
    }
    const abaIndividualAtiva = !document.getElementById('tab-individual').classList.contains('hidden');
    if (abaIndividualAtiva) {
        if (typeof renderIndividualTable === 'function') renderIndividualTable();
    } else {
        if (typeof fetchAndRenderBreakdownChart === 'function') {
            const year = currentDisplayDate.getFullYear();
            const month = currentDisplayDate.getMonth() + 1;
            fetchAndRenderBreakdownChart(year, month);
        }
    }
}

// Ajusta o ícone do botão de tema conforme o que já foi aplicado no <head> (evita flash)
document.addEventListener('DOMContentLoaded', () => {
    const icone = document.getElementById('theme-toggle-icon');
    if (icone) {
        icone.textContent = document.documentElement.classList.contains('dark') ? '☀️' : '🌙';
    }
});

/* ==========================================================
   NAVEGAÇÃO DE MÊS FIXA (sticky), logo abaixo do menu Geral/Individual
   ========================================================== */
// A altura do #top-nav muda conforme o aparelho (notch do iPhone, rotação de tela), então em vez
// de um valor fixo no CSS, medimos a altura real e guardamos numa variável CSS (--topnav-h) que o
// #month-nav-main/#month-nav-ind usam como "top" do sticky.
function ajustarOffsetMesFixo() {
    const topNav = document.getElementById('top-nav');
    if (!topNav) return;
    document.documentElement.style.setProperty('--topnav-h', `${topNav.getBoundingClientRect().height}px`);
}

window.addEventListener('load', ajustarOffsetMesFixo);
window.addEventListener('resize', ajustarOffsetMesFixo);
window.addEventListener('orientationchange', ajustarOffsetMesFixo);
document.addEventListener('DOMContentLoaded', ajustarOffsetMesFixo);

async function loadIndividualData() {
    const month = indCurrentDate.getMonth();
    const year = indCurrentDate.getFullYear();

    // Atualiza Display de Mês
    const monthNames = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
    document.getElementById('ind-month-display').textContent = `${monthNames[month]} ${year}`;

    const response = await fetch(`/api/individual/list?month=${month}&year=${year}`);
    indDataCache = await response.json();
    renderIndividualTable();
    sincronizarCategorias();
    carregarOrcamento();
}

// Card "Orçamento do mês" (aba Individual): quanto já foi gasto, quanto resta da Sobra/Déficit
// da aba Geral e quanto pode gastar por dia até o fim do mês.
async function carregarOrcamento() {
    const card = document.getElementById('budget-card');
    if (!card) return;
    try {
        const mes = indCurrentDate.getMonth() + 1;
        const ano = indCurrentDate.getFullYear();
        // auto=1: no dia 26 o ciclo renova; se o ciclo do mês exibido já acabou, o servidor devolve o ciclo vigente.
        const response = await fetch(`/api/budget-status?year=${ano}&month=${mes}&auto=1`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const d = await response.json();

        // "2026-11-25" -> "25/11"
        const diaMes = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
        const periodo = (d.cicloInicio && d.cicloFim) ? `${diaMes(d.cicloInicio)} a ${diaMes(d.cicloFim)}` : '';

        const pct = d.percentual;
        const cor = pct === null || pct >= 80 ? '#dc2626' : (pct >= 50 ? '#f59e0b' : '#16a34a');
        const larguraBarra = pct === null ? 100 : Math.min(pct, 100);
        const pctTexto = pct === null ? '' : ` (${String(pct).replace('.', ',')}% do disponível)`;

        let linhaRestante;
        if (d.saldo < 0) {
            linhaRestante = `<span style="color:#dc2626;font-weight:700">Déficit de ${formatCurrency(Math.abs(d.saldo))}</span> — o ciclo já passou do que estava disponível.`;
        } else if (d.diasRestantes) {
            const dias = d.diasRestantes === 1 ? '1 dia' : `${d.diasRestantes} dias`;
            linhaRestante = `Restam <b>${formatCurrency(d.saldo)}</b> para ${dias} (até ${diaMes(d.cicloFim)})`
                + (d.gastoDiarioSugerido !== null ? ` → <b>${formatCurrency(d.gastoDiarioSugerido)}</b> por dia.` : '.');
        } else {
            linhaRestante = `Ciclo encerrado em ${diaMes(d.cicloFim)}. Sobraram <b>${formatCurrency(d.saldo)}</b>.`;
        }

        const linhaHoje = (d.diasRestantes && d.gastoHoje > 0 && d.gastoDiarioSugerido !== null)
            ? `<p class="text-xs text-gray-500 mt-1">Hoje você já gastou ${formatCurrency(d.gastoHoje)}.</p>`
            : '';
        const linhaNovoCiclo = d.cicloAvancado
            ? `<p class="text-xs text-gray-500 mb-1">🔄 Novo ciclo iniciado em ${diaMes(d.cicloInicio)}.</p>`
            : '';

        card.innerHTML = `
            <h3 class="text-xs font-bold text-gray-400 uppercase mb-2">💰 Orçamento do ciclo${periodo ? ` · ${periodo}` : ''}</h3>
            ${linhaNovoCiclo}
            <p class="text-sm">Você já gastou <b>${formatCurrency(d.gasto)}</b>${pctTexto}.</p>
            <div class="relative w-full h-3 bg-gray-100 rounded-full overflow-hidden my-2">
                <div style="width:${larguraBarra}%;background:${cor};height:100%;border-radius:9999px;transition:width .4s"></div>
                <div style="position:absolute;left:30%;top:0;width:2px;height:100%;background:rgba(0,0,0,.25)"></div>
                <div style="position:absolute;left:50%;top:0;width:2px;height:100%;background:rgba(0,0,0,.25)"></div>
            </div>
            <p class="text-sm">${linhaRestante}</p>
            ${linhaHoje}
            <p class="text-[10px] text-gray-400 mt-2">O ciclo renova todo dia 26. Considera os gastos lançados pelo chat, pelo formulário e pelas notificações do Santander. Disponível = Sobra / Déficit da aba Geral.</p>`;
        card.classList.remove('hidden');
    } catch (e) {
        console.error('Erro ao carregar orçamento do ciclo:', e);
        card.classList.add('hidden');
    }
}

// Busca as categorias existentes no servidor (incluindo as criadas pelo chat) e atualiza
// os três <select> de categoria, preservando o valor selecionado em cada um quando possível.
async function sincronizarCategorias() {
    try {
        const response = await fetch('/api/individual/categories');
        if (!response.ok) return;
        const categorias = await response.json();
        if (!Array.isArray(categorias) || categorias.length === 0) return;

        const seletores = [
            { id: 'ind-category', comTodas: false },
            { id: 'edit-ind-category', comTodas: false },
            { id: 'filter-category', comTodas: true },
        ];

        for (const { id, comTodas } of seletores) {
            const select = document.getElementById(id);
            if (!select) continue;
            const valorAtual = select.value;
            select.innerHTML = '';
            if (comTodas) {
                const optTodas = document.createElement('option');
                optTodas.value = 'Todas';
                optTodas.textContent = 'Todas Categorias';
                select.appendChild(optTodas);
            }
            for (const categoria of categorias) {
                const opt = document.createElement('option');
                opt.value = categoria;
                opt.textContent = categoria;
                select.appendChild(opt);
            }
            if ([...select.options].some(o => o.value === valorAtual)) {
                select.value = valorAtual;
            }
        }
    } catch (e) {
        console.error('Erro ao sincronizar categorias:', e);
    }
}

let individualChart = null;

// Função para filtrar pelo botão "Conjunto"
function setOwnerFilter(owner) {
    document.getElementById('filter-owner').value = owner;
    loadIndividualData();
}

// Clicar numa fatia do gráfico da aba Individual filtra só o Extrato Detalhado (tabela de baixo),
// igual já funcionava na aba Geral — o gráfico e a tabela de categorias ao lado continuam mostrando
// tudo, sem encolher pra uma fatia só. Clicar de novo na mesma fatia limpa o filtro.
function filtrarPorCategoriaIndividual(categoria) {
    filtroCategoriaIndClique = (filtroCategoriaIndClique === categoria) ? null : categoria;
    aplicarFiltroExtratoIndividual();
}

function limparFiltroCategoriaIndividual() {
    filtroCategoriaIndClique = null;
    aplicarFiltroExtratoIndividual();
}

function aplicarFiltroExtratoIndividual() {
    const lista = filtroCategoriaIndClique
        ? indFilteredCache.filter(item => (item.category || 'Outros') === filtroCategoriaIndClique)
        : indFilteredCache;
    renderIndividualExtrato(lista);

    const aviso = document.getElementById('filtro-categoria-ind-aviso');
    if (aviso) {
        if (filtroCategoriaIndClique) {
            document.getElementById('filtro-categoria-ind-texto').textContent =
                `Filtrando por: ${filtroCategoriaIndClique}`;
            aviso.classList.remove('hidden');
        } else {
            aviso.classList.add('hidden');
        }
    }
}

function renderIndividualPieChart(data) {
    const chartContainer = document.getElementById('individualChartContainer');
    chartContainer.innerHTML = '<canvas id="individual-chart-canvas"></canvas>';
    const ctx = document.getElementById('individual-chart-canvas').getContext('2d');

    if (individualChart) {
        individualChart.destroy();
    }

    if (data.length === 0) {
        chartContainer.innerHTML = '<p class="text-center text-gray-500 py-4">Nenhuma despesa para exibir no gráfico.</p>';
        return;
    }

    // Agrupar dados por categoria
    const categories = {};
    data.forEach(item => {
        const cat = item.category || 'Outros';
        categories[cat] = (categories[cat] || 0) + item.value;
    });

    const breakdownData = Object.entries(categories).map(([category, total]) => ({ category, total }));

    aplicarTemaNosGraficos();
    // Usar a mesma função de cores do seu app original
    const backgroundColors = typeof generateColors === 'function'
        ? generateColors(breakdownData.length)
        : ['#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6', '#64748b'];

    individualChart = new Chart(ctx, {
        type: 'pie',
        data: {
            labels: breakdownData.map(item => item.category),
            datasets: [{
                data: breakdownData.map(item => item.total),
                backgroundColor: backgroundColors,
                borderColor: document.documentElement.classList.contains('dark') ? '#1e293b' : '#ffffff',
                borderWidth: 2,
                hoverOffset: 10,
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            onClick: (evt, elements) => {
                if (elements.length > 0) {
                    filtrarPorCategoriaIndividual(breakdownData[elements[0].index].category);
                }
            },
            onHover: (evt, elements) => {
                evt.native.target.style.cursor = elements.length > 0 ? 'pointer' : 'default';
            },
            plugins: {
                legend: { position: 'top' },
                tooltip: {
                    callbacks: {
                        label: function (context) {
                            let label = context.label || '';
                            if (context.parsed !== null) {
                                // Usa a mesma função de formatar moeda do seu app
                                label += ': ' + formatCurrency(context.parsed);
                            }
                            return label;
                        }
                    }
                }
            }
        }
    });

    // Renderiza a Tabela de Detalhes Lateral — mapeia categoria -> cor pela MESMA ordem usada
    // no gráfico (antes de ordenar por total), pra bolinha da tabela bater com a fatia da pizza.
    const mapaCores = {};
    breakdownData.forEach((item, i) => { mapaCores[item.category] = backgroundColors[i]; });
    renderIndividualCategoryTable(breakdownData, mapaCores);
}

function renderIndividualCategoryTable(breakdownList, mapaCores = {}) {
    const tbody = document.getElementById('individual-category-body');
    tbody.innerHTML = '';

    if (breakdownList.length > 0) {
        [...breakdownList].sort((a, b) => b.total - a.total).forEach(item => {
            const row = tbody.insertRow();
            row.className = 'hover:bg-gray-50';
            const cellCat = row.insertCell(0);
            const cellTotal = row.insertCell(1);

            const cor = mapaCores[item.category] || '#94a3b8';
            cellCat.innerHTML = `<span class="inline-block w-2.5 h-2.5 rounded-full mr-2 align-middle" style="background-color:${cor}"></span><span class="align-middle">${item.category}</span>`;
            cellCat.classList.add('px-3', 'py-2', 'text-sm', 'text-gray-700');

            cellTotal.textContent = formatCurrency(item.total);
            cellTotal.classList.add('px-3', 'py-2', 'text-right', 'text-sm', 'font-bold', 'text-gray-900');
        });
    } else {
        tbody.innerHTML = '<tr><td colspan="2" class="text-center py-4 text-gray-500">Nenhum gasto registrado.</td></tr>';
    }
}


// Atualize sua função principal de renderização para chamar a nova lógica
function renderIndividualTable() {
    document.getElementById('ind-date').value = new Date().toISOString().split('T')[0];

    // Pegando os valores dos dois filtros
    const filterOwner = document.getElementById('filter-owner').value;
    const filterCategory = document.getElementById('filter-category').value;

    const personCardsContainer = document.getElementById('individual-cards');

    // 1. Calcular Totais por Pessoa (Sempre do mês inteiro, independente do filtro)
    const personTotals = { Any: 0, Kevin: 0, Conjunto: 0 };
    indDataCache.forEach(item => {
        if (personTotals.hasOwnProperty(item.owner)) {
            personTotals[item.owner] += item.value;
        }
    });

    // 2. Renderizar os Cards de Pessoa (Any, Kevin, Conjunto) + Total geral logo abaixo
    const iconesPorPessoa = { Any: '👩', Kevin: '🧑', Conjunto: '🤝' };
    const totalGeralIndividual = personTotals.Any + personTotals.Kevin + personTotals.Conjunto;
    personCardsContainer.innerHTML = Object.entries(personTotals).map(([name, total]) => `
        <div class="summary-card bg-white border-blue-200">
            <h3 class="text-xs font-bold text-gray-400 uppercase tracking-wider">${iconesPorPessoa[name] || '👤'} ${name}</h3>
            <p class="text-xl font-black text-blue-600">${formatCurrency(total)}</p>
        </div>
    `).join('') + `
        <div class="summary-card bg-gray-800 text-white border-gray-900">
            <h3 class="text-xs font-bold text-gray-300 uppercase tracking-wider">💳 Total</h3>
            <p class="text-xl font-black">${formatCurrency(totalGeralIndividual)}</p>
        </div>
    `;

    // 3. Filtrar dados para o gráfico e extrato (combinando Dono e Categoria — os dois selects)
    const filtered = indDataCache.filter(item => {
        const matchOwner = filterOwner === 'Todos' || item.owner === filterOwner;
        const matchCategory = filterCategory === 'Todas' || (item.category && item.category === filterCategory) || (!item.category && filterCategory === 'Outros');

        return matchOwner && matchCategory;
    });
    indFilteredCache = filtered;
    // Toda vez que os dados mudam (mês, selects), o filtro de CLIQUE no gráfico reseta — senão
    // ficaria preso numa categoria antiga sem o usuário saber por quê.
    filtroCategoriaIndClique = null;

    // Atualiza Gráfico e Tabela de Categoria Lateral (sempre com TODOS os dados filtrados pelos
    // selects — clicar numa fatia não deve encolher o gráfico, só o extrato abaixo dele)
    renderIndividualPieChart(filtered);

    // 4. Preencher o Extrato Detalhado (Tabela de baixo)
    aplicarFiltroExtratoIndividual();
}

function renderIndividualExtrato(lista) {
    const tbody = document.getElementById('individual-table-body');
    tbody.innerHTML = '';

    if (lista.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-gray-500">Nenhum gasto encontrado.</td></tr>';
        return;
    }

    lista.forEach(item => {
        // Mostra a data REAL da compra quando existir (ex: lançado pelo chat com "vale pro mês
        // seguinte" — o mês/tabela é o de referência, mas a data exibida é o dia que você comprou de fato).
        const dateStr = new Date(item.dataCompra || item.date).toLocaleDateString('pt-BR', { timeZone: 'UTC' });
        tbody.innerHTML += `
            <tr class="border-b hover:bg-gray-50">
                <td class="p-4 text-gray-500 text-sm">${dateStr}</td>
                <td class="p-4">
                    <div class="font-medium text-gray-700">${item.description}</div>
                    <div class="text-[10px] text-gray-400 uppercase">${item.category}</div>
                </td>
                <td class="p-4"><span class="bg-gray-100 text-gray-600 px-2 py-0.5 rounded text-[10px] font-bold">${item.owner}</span></td>
                <td class="p-4 text-right font-bold text-blue-600">${formatCurrency(item.value)}</td>
                <td class="p-4 text-center">
                    <div class="flex justify-center gap-2">
                        <button onclick="openEditInd('${item._id}')" class="text-blue-400 hover:text-blue-600">✏️</button>
                        <button onclick="deleteInd('${item._id}')" class="text-red-400 hover:text-red-600">🗑️</button>
                    </div>
                </td>
            </tr>
        `;
    });
}

let consorciosSalvos = [];

// Chama isso quando carregar a página ou mudar de aba
async function loadConsorciosList() {
    try {
        const res = await fetch('/api/consorcios');
        consorciosSalvos = await res.json();

        const select = document.getElementById('select-consorcio-ativo');
        select.innerHTML = '<option value="">-- Novo Simulador Livre --</option>';

        consorciosSalvos.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c._id;
            opt.textContent = c.name;
            select.appendChild(opt);
        });
    } catch (e) { console.error("Erro ao listar consórcios", e); }
}

function carregarConsorcioSelecionado() {
    const id = document.getElementById('select-consorcio-ativo').value;
    const btnDelete = document.getElementById('btn-delete-consorcio');
    const labelBtn = document.getElementById('label-btn-salvar-cons');
    const inputId = document.getElementById('cons-id-ativo');

    if (!id) {
        // --- MODO: NOVO SIMULADOR LIVRE ---
        inputId.value = "";
        btnDelete.classList.add('hidden');
        labelBtn.innerText = "Salvar Novo";

        // Limpa todos os inputs para valores padrão/zerados
        document.getElementById('cons-valor-carta').value = 0; // Valor padrão ou 0
        document.getElementById('cons-mes-contemplacao').value = 0;
        document.getElementById('cons-parcela-pre').value = 0;
        document.getElementById('cons-parcela-pos').value = 0;
        document.getElementById('cons-lance').value = 0;
        document.getElementById('cons-venda-agio').value = 0;
        document.getElementById('cons-percent-comissao').value = 0;
        document.getElementById('cons-valor-comissao').value = 0;

        // Atualiza os labels visuais (se houver)
        if (document.getElementById('label-percent-venda')) {
            document.getElementById('label-percent-venda').innerText = "40.0%";
        }

        // Recalcula para mostrar o gráfico zerado/vazio
        if (typeof calcularSimulacaoReal === "function") calcularSimulacaoReal();
        return;
    }

    // --- MODO: CARREGAR SALVO ---
    const c = consorciosSalvos.find(item => item._id === id);
    if (c) {
        inputId.value = c._id;
        document.getElementById('cons-valor-carta').value = c.valorCarta || 0;
        document.getElementById('cons-mes-contemplacao').value = c.mesContemplacao || 0;
        document.getElementById('cons-parcela-pre').value = c.parcelaPre || 0;
        document.getElementById('cons-parcela-pos').value = c.parcelaPos || 0;
        document.getElementById('cons-lance').value = c.lance || 0;
        document.getElementById('cons-venda-agio').value = c.vendaAgio || 0;
        document.getElementById('cons-percent-comissao').value = c.percentComissao || 0;
        document.getElementById('cons-valor-comissao').value = c.valorComissao || 0;

        btnDelete.classList.remove('hidden');
        labelBtn.innerText = "Atualizar Dados";

        if (typeof calcularSimulacaoReal === "function") calcularSimulacaoReal();
    }
}

async function salvarConsorcio() {
    const idExistente = document.getElementById('cons-id-ativo').value;
    let nome = "";

    if (!idExistente) {
        nome = prompt("Dê um nome para este novo projeto:");
        if (!nome) return;
    } else {
        const atual = consorciosSalvos.find(c => c._id === idExistente);
        nome = atual.name;
    }

    const data = {
        name: nome,
        valorCarta: parseFloat(document.getElementById('cons-valor-carta').value) || 0,
        mesContemplacao: parseInt(document.getElementById('cons-mes-contemplacao').value) || 0,
        parcelaPre: parseFloat(document.getElementById('cons-parcela-pre').value) || 0,
        parcelaPos: parseFloat(document.getElementById('cons-parcela-pos').value) || 0,
        lance: parseFloat(document.getElementById('cons-lance').value) || 0,
        vendaAgio: parseFloat(document.getElementById('cons-venda-agio').value) || 0,
        percentComissao: parseFloat(document.getElementById('cons-percent-comissao').value) || 0,
        valorComissao: parseFloat(document.getElementById('cons-valor-comissao').value) || 0
    };

    if (idExistente) data._id = idExistente;

    const response = await fetch('/api/consorcios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
    });

    if (response.ok) {
        showNotification(idExistente ? "Consórcio atualizado!" : "Consórcio salvo!");
        await loadConsorciosList();
        if (!idExistente) {
            // Se era novo, seleciona ele automaticamente após salvar
            const novo = await response.json();
            document.getElementById('select-consorcio-ativo').value = novo._id;
            carregarConsorcioSelecionado();
        }
    }
}

async function deletarConsorcioAtivo() {
    const id = document.getElementById('select-consorcio-ativo').value;
    if (!id || !confirm("Apagar este consórcio permanentemente?")) return;

    await fetch(`/api/consorcios/${id}`, { method: 'DELETE' });
    showNotification("Removido com sucesso.");
    document.getElementById('select-consorcio-ativo').value = "";
    carregarConsorcioSelecionado();
    loadConsorciosList();
}

function changeIndMonth(step) {
    indCurrentDate.setMonth(indCurrentDate.getMonth() + step);
    loadIndividualData();
}

async function deleteInd(id) {
    const item = indDataCache.find(i => i._id === id);
    const parcelado = item && ehGastoParcelado(item);
    const pergunta = parcelado
        ? "Este gasto é parcelado. Excluir esta parcela e todas as parcelas seguintes?"
        : "Excluir?";
    if (!confirm(pergunta)) return;
    try {
        const response = await fetch(`/api/individual/${id}`, { method: 'DELETE' });
        const resultado = await response.json().catch(() => ({}));
        if (response.ok && resultado.deletados > 1) {
            showNotification(`${resultado.deletados} parcelas excluídas.`);
        }
    } catch (err) {
        console.error("Erro ao excluir:", err);
        showNotification("Erro ao excluir o gasto.", true);
    }
    loadIndividualData();
}

// Identifica o grupo de parcelas de uma compra (ligar as parcelas permite excluir as seguintes de uma vez)
function gerarIdGrupo() {
    return (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

// 2. Atualize o Listener do Formulário para enviar a data selecionada
document.getElementById('individual-form').addEventListener('submit', async (e) => {
    e.preventDefault();

    const inputDate = document.getElementById('ind-date').value;
    const description = document.getElementById('ind-desc').value;
    const totalValue = parseFloat(document.getElementById('ind-value').value);
    const category = document.getElementById('ind-category').value;
    const installments = parseInt(document.getElementById('ind-installments').value) || 1;

    // Pegar donos selecionados (Kevin, Any, Conjunto)
    const selectedOwners = Array.from(document.querySelectorAll('input[name="owner-opt"]:checked'))
        .map(cb => cb.value);

    if (selectedOwners.length === 0) {
        showNotification("Selecione pelo menos um dono.", true);
        return;
    }

    // Cálculo do valor por pessoa e por parcela
    const valuePerPerson = totalValue / selectedOwners.length;
    const valuePerInstallment = valuePerPerson / installments;

    try {
        const payloads = [];

        // Loop para cada dono selecionado
        selectedOwners.forEach(owner => {
            // Cada dono tem seu próprio grupo de parcelas
            const grupoParcelas = installments > 1 ? gerarIdGrupo() : undefined;
            // Loop para cada parcela
            for (let i = 0; i < installments; i++) {
                const [year, month, day] = inputDate.split('-').map(Number);
                const date = new Date(Date.UTC(year, month - 1, day));
                // Adicionamos os meses das parcelas
                date.setUTCMonth(date.getUTCMonth() + i);
                const payload = {
                    description: installments > 1 ? `${description} (${i + 1}/${installments})` : description,
                    value: valuePerInstallment,
                    owner: owner,
                    category: category,
                    date: date.toISOString()
                };
                if (grupoParcelas) {
                    payload.grupoParcelas = grupoParcelas;
                    payload.parcelaNumero = i + 1;
                    payload.parcelaTotal = installments;
                }
                payloads.push(payload);
            }
        });

        // Um por vez: cada lançamento soma na "Fatura Unique" do seu mês, e fazer isso em paralelo
        // para o mesmo mês poderia criar a fatura em duplicidade.
        for (const payload of payloads) {
            const resp = await fetch('/api/individual', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        }

        showNotification(installments > 1
            ? `Compra parcelada em ${installments}x salva com sucesso!`
            : "Gasto adicionado!");

        e.target.reset();

        // Reseta campos padrões
        document.getElementById('ind-date').value = new Date().toISOString().split('T')[0];
        document.getElementById('ind-installments').value = 1;
        document.querySelectorAll('input[name="owner-opt"]').forEach(cb => cb.checked = false);

        loadIndividualData();
    } catch (err) {
        console.error("Erro ao salvar:", err);
        showNotification("Erro ao processar parcelamento.", true);
    }
});

/* ==========================================================
   FECHAMENTO DA FATURA (cartão fecha dia 25)
   ========================================================== */
const MESES_NOMES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
    'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

const BILLING_DISMISSED_KEY = 'billingBannerDismissedCiclo';
let ultimoCicloFatura = null; // guardado pra "Não mostrar novamente" saber qual ciclo marcar
let jaSincronizouMesComOverride = false; // só força a virada de mês uma vez por carregamento da página

async function checarStatusFatura() {
    try {
        const response = await fetch('/api/billing-status');
        const status = await response.json();
        ultimoCicloFatura = status.cicloAtual;

        // Se o modo "próximo mês" já está ativo e ainda não sincronizamos a tela nesta sessão
        // (ex: acabou de abrir o app/aba com o override já ligado de antes), mostra logo o mês
        // seguinte — é pra lá que os novos gastos estão contando.
        if (status.overrideAtivo && !jaSincronizouMesComOverride) {
            jaSincronizouMesComOverride = true;
            indCurrentDate = new Date(status.overrideAno, status.overrideMes - 1, 1);
        }

        const banner = document.getElementById('billing-banner');
        const indicator = document.getElementById('billing-indicator');

        // "Não mostrar novamente" é por aparelho e vale só pro ciclo atual (mês em que a fatura fechou).
        // No próximo ciclo (mês seguinte), o banner volta a aparecer normalmente.
        const dismissedCiclo = localStorage.getItem(BILLING_DISMISSED_KEY);
        const foiDispensadoNesseCiclo = dismissedCiclo === status.cicloAtual;

        if (status.showBanner && !foiDispensadoNesseCiclo) {
            document.getElementById('billing-banner-text').textContent =
                `A fatura fecha hoje! A partir de agora, os gastos podem valer para ${MESES_NOMES[status.proximoMes - 1]}.`;
            banner.classList.remove('hidden');
        } else {
            banner.classList.add('hidden');
        }

        if (status.overrideAtivo) {
            document.getElementById('billing-indicator-mes').textContent =
                `${MESES_NOMES[status.overrideMes - 1]}/${status.overrideAno}`;
            indicator.classList.remove('hidden');
        } else {
            indicator.classList.add('hidden');
        }
    } catch (err) {
        console.error('Erro ao checar status da fatura:', err);
    }
}

function dispensarBannerFatura() {
    if (ultimoCicloFatura) {
        localStorage.setItem(BILLING_DISMISSED_KEY, ultimoCicloFatura);
    }
    document.getElementById('billing-banner').classList.add('hidden');
}

async function ativarProximoMes() {
    try {
        const response = await fetch('/api/billing-toggle', { method: 'POST' });
        const data = await response.json();
        if (!response.ok) {
            showNotification(data.error || 'Erro ao ativar modo próximo mês.', true);
            return;
        }
        showNotification(`A partir de agora, novos gastos valem para ${MESES_NOMES[data.overrideMes - 1]}/${data.overrideAno}!`);

        // Já muda a visualização pro mês seguinte, já que é pra lá que os novos gastos estão indo
        // (mesma convenção de data local usada em changeIndMonth, pra não sofrer deslocamento de fuso)
        jaSincronizouMesComOverride = true;
        indCurrentDate = new Date(data.overrideAno, data.overrideMes - 1, 1);
        checarStatusFatura();
        loadIndividualData();
    } catch (err) {
        console.error('Erro ao ativar modo próximo mês:', err);
        showNotification('Erro de conexão ao ativar modo próximo mês.', true);
    }
}

/* ==========================================================
   PDF DO MÊS (aba Individual e aba Geral)
   Gerado no próprio navegador com jsPDF + AutoTable, carregados da CDN só quando
   o botão é clicado (precisa de internet na primeira vez que usar).
   ========================================================== */
const PDF_LIBS = [
    'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js',
];
const MESES_PDF = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
    'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];

function carregarScriptExterno(src) {
    return new Promise((resolve, reject) => {
        if (document.querySelector(`script[src="${src}"]`)) return resolve();
        const s = document.createElement('script');
        s.src = src;
        s.onload = resolve;
        s.onerror = () => reject(new Error(`Não consegui carregar ${src}`));
        document.head.appendChild(s);
    });
}

async function carregarBibliotecasPdf() {
    if (window.jspdf && window.jspdf.jsPDF) {
        const teste = new window.jspdf.jsPDF();
        if (typeof teste.autoTable === 'function') return window.jspdf.jsPDF;
    }
    for (const src of PDF_LIBS) await carregarScriptExterno(src); // em ordem: o plugin precisa do jsPDF
    return window.jspdf.jsPDF;
}

// Monta o PDF (A4, retrato) a partir de um relatório já calculado:
// cfg = { titulo, subtitulo, resumo: [[rótulo, valor]], categorias: [[nome, valor, %]],
//         tituloCategorias, colunas: [...], linhas: [[...]], colunasDireita: [índices], rodapeTabela: [...] }
function montarPdfRelatorio(JsPDF, cfg) {
    const doc = new JsPDF({ unit: 'mm', format: 'a4' });
    const larguraPagina = doc.internal.pageSize.getWidth();
    const margem = 14;
    const azul = [37, 99, 235];
    const cinza = [107, 114, 128];

    // Cabeçalho
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(18);
    doc.setTextColor(31, 41, 55);
    doc.text(cfg.titulo, margem, 18);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(11);
    doc.setTextColor(...cinza);
    doc.text(cfg.subtitulo, margem, 25);
    doc.setDrawColor(...azul);
    doc.setLineWidth(0.6);
    doc.line(margem, 28, larguraPagina - margem, 28);

    // Resumo (rótulo / valor)
    doc.autoTable({
        startY: 33,
        body: cfg.resumo,
        theme: 'plain',
        styles: { fontSize: 10, cellPadding: 1.2, textColor: [31, 41, 55] },
        columnStyles: { 0: { fontStyle: 'bold', cellWidth: 55 }, 1: { halign: 'left' } },
        margin: { left: margem, right: margem },
    });

    // Por categoria
    if (cfg.categorias && cfg.categorias.length) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(11);
        doc.setTextColor(31, 41, 55);
        const y = doc.lastAutoTable.finalY + 8;
        doc.text(cfg.tituloCategorias || 'Por categoria', margem, y);
        doc.autoTable({
            startY: y + 2,
            head: [['Categoria', { content: 'Total', styles: { halign: 'right' } }, { content: '%', styles: { halign: 'right' } }]],
            body: cfg.categorias,
            theme: 'striped',
            headStyles: { fillColor: azul, fontSize: 9 },
            styles: { fontSize: 9, cellPadding: 1.8 },
            columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right', cellWidth: 20 } },
            margin: { left: margem, right: margem },
        });
    }

    // Lançamentos
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(31, 41, 55);
    const yLanc = doc.lastAutoTable.finalY + 8;
    // Evita o título ficar sozinho no pé da página
    if (yLanc > doc.internal.pageSize.getHeight() - 35) doc.addPage();
    const yTitulo = (yLanc > doc.internal.pageSize.getHeight() - 35) ? 18 : yLanc;
    doc.text('Lançamentos', margem, yTitulo);

    const estilosColunas = {};
    const direita = cfg.colunasDireita || [];
    direita.forEach(i => { estilosColunas[i] = { halign: 'right' }; });
    // Cabeçalho e rodapé não herdam o alinhamento da coluna: precisa ser dito célula a célula
    const alinhar = (linha) => linha.map((c, i) => direita.includes(i) ? { content: c, styles: { halign: 'right' } } : c);
    doc.autoTable({
        startY: yTitulo + 2,
        head: [alinhar(cfg.colunas)],
        body: cfg.linhas.length ? cfg.linhas : [[{ content: 'Nenhum lançamento neste mês.', colSpan: cfg.colunas.length, styles: { halign: 'center' } }]],
        foot: cfg.rodapeTabela ? [alinhar(cfg.rodapeTabela)] : undefined,
        showFoot: 'lastPage',
        theme: 'striped',
        headStyles: { fillColor: azul, fontSize: 9 },
        footStyles: { fillColor: [31, 41, 55], textColor: 255, fontSize: 9 },
        styles: { fontSize: 8.5, cellPadding: 1.8, overflow: 'linebreak' },
        columnStyles: estilosColunas,
        margin: { left: margem, right: margem, bottom: 16 },
    });

    // Rodapé de todas as páginas
    const total = doc.internal.getNumberOfPages();
    const agora = new Date().toLocaleString('pt-BR');
    for (let p = 1; p <= total; p++) {
        doc.setPage(p);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(...cinza);
        const altura = doc.internal.pageSize.getHeight();
        doc.text(`Gerado em ${agora}`, margem, altura - 8);
        doc.text(`Página ${p} de ${total}`, larguraPagina - margem, altura - 8, { align: 'right' });
    }
    return doc;
}

// Soma por categoria, do maior pro menor, já formatado: [[nome, "R$ ...", "12,3%"]]
function agruparPorCategoriaPdf(itens) {
    const mapa = {};
    let total = 0;
    itens.forEach(i => {
        const cat = i.category || 'Outros';
        mapa[cat] = (mapa[cat] || 0) + i.value;
        total += i.value;
    });
    return Object.entries(mapa)
        .sort((a, b) => b[1] - a[1])
        .map(([cat, v]) => [cat, formatCurrency(v), total > 0 ? `${(v / total * 100).toFixed(1).replace('.', ',')}%` : '-']);
}

function relatorioIndividualPdf(itens, ano, mes) {
    const ordenados = [...itens].sort((a, b) => new Date(a.dataCompra || a.date) - new Date(b.dataCompra || b.date));
    const total = ordenados.reduce((s, i) => s + i.value, 0);
    const porDono = {};
    ordenados.forEach(i => { porDono[i.owner] = (porDono[i.owner] || 0) + i.value; });
    const resumo = [['Total do mês', formatCurrency(total)]];
    ['Any', 'Kevin', 'Conjunto'].forEach(d => resumo.push([d, formatCurrency(porDono[d] || 0)]));
    Object.keys(porDono).filter(d => !['Any', 'Kevin', 'Conjunto'].includes(d))
        .forEach(d => resumo.push([d, formatCurrency(porDono[d])]));
    resumo.push(['Lançamentos', String(ordenados.length)]);
    return {
        titulo: 'Gastos individuais',
        subtitulo: `${MESES_PDF[mes - 1]} de ${ano}`,
        resumo,
        tituloCategorias: 'Por categoria',
        categorias: agruparPorCategoriaPdf(ordenados),
        colunas: ['Data', 'Descrição', 'Categoria', 'Dono', 'Valor'],
        linhas: ordenados.map(i => [
            new Date(i.dataCompra || i.date).toLocaleDateString('pt-BR', { timeZone: 'UTC' }),
            i.description || '',
            i.category || 'Outros',
            i.owner || '',
            formatCurrency(i.value),
        ]),
        colunasDireita: [4],
        rodapeTabela: ['', 'Total', '', '', formatCurrency(total)],
    };
}

function relatorioGeralPdf(transacoes, ano, mes) {
    const ordenadas = [...transacoes].sort((a, b) => new Date(a.date) - new Date(b.date));
    const receitas = ordenadas.filter(t => t.type === 'RECEITA');
    const despesas = ordenadas.filter(t => t.type !== 'RECEITA');
    const totalReceitas = receitas.reduce((s, t) => s + t.value, 0);
    const totalDespesas = despesas.reduce((s, t) => s + t.value, 0);
    const saldo = totalReceitas - totalDespesas;
    return {
        titulo: 'Extrato do mês (Geral)',
        subtitulo: `${MESES_PDF[mes - 1]} de ${ano}`,
        resumo: [
            ['Receitas', formatCurrency(totalReceitas)],
            ['Despesas', formatCurrency(totalDespesas)],
            [saldo >= 0 ? 'Sobra' : 'Déficit', formatCurrency(Math.abs(saldo))],
            ['Lançamentos', String(ordenadas.length)],
        ],
        tituloCategorias: 'Despesas por categoria',
        categorias: agruparPorCategoriaPdf(despesas),
        colunas: ['Data', 'Descrição', 'Categoria', 'Tipo', 'Valor'],
        linhas: ordenadas.map(t => [
            new Date(t.date).toLocaleDateString('pt-BR', { timeZone: 'UTC' }),
            (t.description || '') + (t.isRecurrent ? ' (recorrente)' : ''),
            t.category || 'Outros',
            t.type === 'RECEITA' ? 'Receita' : 'Despesa',
            (t.type === 'RECEITA' ? '+ ' : '- ') + formatCurrency(t.value),
        ]),
        colunasDireita: [4],
        rodapeTabela: ['', saldo >= 0 ? 'Sobra do mês' : 'Déficit do mês', '', '', formatCurrency(saldo)],
    };
}

async function baixarPdfRelatorio(cfg, nomeArquivo) {
    showNotification('Gerando PDF...');
    try {
        const JsPDF = await carregarBibliotecasPdf();
        montarPdfRelatorio(JsPDF, cfg).save(nomeArquivo);
    } catch (e) {
        console.error('Erro ao gerar PDF:', e);
        showNotification('Não consegui gerar o PDF. Confira a conexão com a internet e tente de novo.', true);
    }
}

async function reclassificarMesIndividual() {
    const ano = indCurrentDate.getFullYear();
    const mes = indCurrentDate.getMonth() + 1;
    const nomeMes = `${MESES_PDF[mes - 1]} de ${ano}`;
    const post = (extra) => fetch('/api/individual/reclassificar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ano, mes, ...extra }),
    }).then(r => r.json().then(j => { if (!r.ok) throw new Error(j.error || 'Erro'); return j; }));
    try {
        const previa = await post({ simular: true });
        if (!previa.alterados) {
            showNotification('Nada para reclassificar em ' + nomeMes + '.');
            return;
        }
        const exemplos = previa.itens.slice(0, 8).map(i => `• ${i.description}: ${i.de} → ${i.para}`).join('\n');
        const mais = previa.alterados > 8 ? `\n... e mais ${previa.alterados - 8}` : '';
        if (!confirm(`Reclassificar ${previa.alterados} gasto(s) de ${nomeMes}?\n\n${exemplos}${mais}`)) return;
        const r = await post({});
        showNotification(`${r.alterados} gasto(s) reclassificado(s).`);
        await sincronizarCategorias();
        loadIndividualData();
    } catch (e) {
        console.error('Erro ao reclassificar:', e);
        showNotification('Não consegui reclassificar agora. Tente de novo.', true);
    }
}

function exportarPdfIndividual() {
    const ano = indCurrentDate.getFullYear();
    const mes = indCurrentDate.getMonth() + 1;
    baixarPdfRelatorio(
        relatorioIndividualPdf(indDataCache, ano, mes),
        `gastos-individuais-${ano}-${String(mes).padStart(2, '0')}.pdf`
    );
}

function exportarPdfGeral() {
    const ano = currentDisplayDate.getFullYear();
    const mes = currentDisplayDate.getMonth() + 1;
    baixarPdfRelatorio(
        relatorioGeralPdf(ultimasTransacoesGeral, ano, mes),
        `extrato-geral-${ano}-${String(mes).padStart(2, '0')}.pdf`
    );
}

/* ==========================================================
   CHAT DE GASTOS (Claude API)
   ========================================================== */
const CHAT_OWNER_KEY = 'chatOwner';
let chatHistoryCarregado = false;

// Abre/fecha o painel flutuante do chat (ícone 💬 fixo no canto da tela, disponível nas duas abas).
function toggleChatPanel() {
    const panel = document.getElementById('chat-panel');
    const fab = document.getElementById('chat-fab');
    if (!panel || !fab) return;

    const vaiAbrir = panel.classList.contains('hidden');
    if (vaiAbrir) {
        panel.classList.remove('hidden');
        fab.classList.add('hidden');
        initChat();
    } else {
        panel.classList.add('hidden');
        fab.classList.remove('hidden');
        // Fechar o painel também sai do modo tela cheia, se estava ativo
        const card = document.getElementById('chat-card');
        if (card && card.classList.contains('chat-fullscreen')) {
            toggleChatFullscreen();
        }
    }
}

function initChat() {
    const owner = localStorage.getItem(CHAT_OWNER_KEY);
    const picker = document.getElementById('chat-picker-owner');
    const container = document.getElementById('chat-container');
    const badge = document.getElementById('chat-owner-badge');

    if (!owner) {
        picker.classList.remove('hidden');
        container.classList.add('hidden');
        return;
    }

    picker.classList.add('hidden');
    container.classList.remove('hidden');
    badge.textContent = owner;

    if (!chatHistoryCarregado) {
        chatHistoryCarregado = true;
        carregarHistoricoChat();
    }
}

function definirChatOwner(owner) {
    localStorage.setItem(CHAT_OWNER_KEY, owner);
    initChat();
}

function toggleChatFullscreen() {
    const card = document.getElementById('chat-card');
    const btn = document.getElementById('chat-expand-btn');
    const cheio = card.classList.toggle('chat-fullscreen');
    document.body.classList.toggle('overflow-hidden', cheio);
    if (btn) {
        btn.textContent = cheio ? '✕' : '⛶';
        btn.title = cheio ? 'Fechar chat expandido' : 'Expandir chat';
    }
    const wrapper = document.getElementById('chat-messages');
    if (wrapper) wrapper.scrollTop = wrapper.scrollHeight;
}

function trocarChatOwner() {
    const atual = localStorage.getItem(CHAT_OWNER_KEY);
    const novo = atual === 'Kevin' ? 'Any' : 'Kevin';
    if (confirm(`Trocar de "${atual}" para "${novo}" neste aparelho?`)) {
        definirChatOwner(novo);
    }
}

// Escapa HTML e converte uma formatação leve de markdown (negrito, itálico, listas simples e
// quebras de linha) em HTML seguro. Só é usado para mensagens do assistente — a mensagem do
// usuário continua sempre como texto puro (sem interpretar HTML/markdown).
function formatarMarkdownSimples(texto) {
    const escapado = (texto || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    let html = escapado
        // negrito: **texto**
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        // itálico: *texto* (depois do negrito, pra não conflitar com **)
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
        // itens de lista "- item" ou "• item" em início de linha
        .replace(/^[-•]\s+(.*)$/gm, '• $1');

    return html.replace(/\n/g, '<br>');
}

function renderChatMessage(role, content) {
    const wrapper = document.getElementById('chat-messages');
    const bubble = document.createElement('div');

    if (role === 'user') {
        bubble.className = 'self-end max-w-[80%] bg-blue-600 text-white text-sm px-3 py-2 rounded-2xl rounded-br-sm whitespace-pre-wrap';
        bubble.textContent = content;
    } else {
        bubble.className = 'self-start max-w-[80%] bg-white border border-gray-200 text-gray-800 text-sm px-3 py-2 rounded-2xl rounded-bl-sm shadow-sm whitespace-pre-wrap';
        bubble.innerHTML = formatarMarkdownSimples(content);
    }
    wrapper.appendChild(bubble);
    wrapper.scrollTop = wrapper.scrollHeight;
    return bubble;
}

// Atualiza o conteúdo de uma bolha do assistente já renderizada (ex: trocar "..." pela resposta final).
function atualizarBolhaAssistente(bubble, content) {
    bubble.innerHTML = formatarMarkdownSimples(content);
}

async function carregarHistoricoChat() {
    try {
        const response = await fetch('/api/chat/history?limit=30');
        const mensagens = await response.json();
        const wrapper = document.getElementById('chat-messages');
        wrapper.innerHTML = '';
        if (mensagens.length === 0) {
            renderChatMessage('assistant', 'Oi! Me conta um gasto (ex: "Monster 12,99") ou pergunta algo tipo "no que eu mais gastei esse mês".');
            return;
        }
        mensagens.forEach(m => renderChatMessage(m.role, m.content));
    } catch (err) {
        console.error('Erro ao carregar histórico do chat:', err);
    }
}

// Textarea de mensagem: cresce sozinha até um limite, e some quebras de linha voltam ao tamanho inicial.
const CHAT_INPUT_MAX_HEIGHT = 120; // px
function ajustarAlturaChatInput() {
    const input = document.getElementById('chat-input');
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, CHAT_INPUT_MAX_HEIGHT) + 'px';
}

document.getElementById('chat-input')?.addEventListener('input', ajustarAlturaChatInput);

// Enter envia a mensagem; Shift+Enter quebra linha (permite formatar a mensagem com vários itens).
document.getElementById('chat-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        document.getElementById('chat-form')?.requestSubmit();
    }
});

document.getElementById('chat-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('chat-input');
    const sendBtn = document.getElementById('chat-send-btn');
    const message = input.value.trim();
    if (!message) return;

    renderChatMessage('user', message);
    input.value = '';
    ajustarAlturaChatInput();
    sendBtn.disabled = true;

    const bubbleCarregando = renderChatMessage('assistant', '...');

    try {
        const owner = localStorage.getItem(CHAT_OWNER_KEY) || 'Conjunto';
        // Manda o mês/ano que estão sendo exibidos na tela agora — é pra esse mês que os gastos
        // lançados pelo chat devem contar (o mesmo mês visível na aba Individual).
        const refMes = indCurrentDate.getMonth() + 1;
        const refAno = indCurrentDate.getFullYear();
        const response = await fetch('/api/chat/message', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message, defaultOwner: owner, refMes, refAno }),
        });
        const data = await response.json();

        if (!response.ok) {
            atualizarBolhaAssistente(bubbleCarregando, data.error || 'Erro ao processar mensagem.');
        } else {
            atualizarBolhaAssistente(bubbleCarregando, data.reply);
            if (data.action === 'gasto' || data.action === 'gasto_parcelado' || data.action === 'gastos_multiplos') {
                loadIndividualData();
            }
        }
    } catch (err) {
        console.error('Erro no chat:', err);
        atualizarBolhaAssistente(bubbleCarregando, 'Erro de conexão com o servidor.');
    } finally {
        sendBtn.disabled = false;
        input.focus();
    }
});

/**
 * Renderiza a lista detalhada de transações.
 */
// "mostrarSaldo" desliga o saldo acumulado quando a lista está filtrada por categoria — o saldo
// corrido só faz sentido considerando TODAS as transações do mês, não um subconjunto filtrado.
function renderTransactionList(transactions, mostrarSaldo = true) {
    const tbody = document.querySelector('#transaction-list-table tbody');
    tbody.innerHTML = '';

    if (transactions.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" class="text-center text-gray-500 py-4">Nenhuma transação encontrada para este mês.</td></tr>';
        return;
    }

    // Reinicia o saldo para o cálculo deste mês
    let saldoAcumulado = 0;

    transactions.forEach(t => {
        const row = tbody.insertRow();

        const date = new Date(t.date);
        const formattedDate = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'UTC' }).format(date);

        const isReceita = t.type === 'RECEITA';
        const valueClass = isReceita ? 'text-green-600' : 'text-red-600';
        const recurrentIcon = t.isRecurrent ? '⚡' : '';

        // Cálculo do saldo linha a linha
        if (isReceita) {
            saldoAcumulado += t.value;
        } else {
            saldoAcumulado -= t.value;
        }

        row.insertCell(0).innerHTML = `<span class="text-gray-500">${formattedDate}</span>`;
        row.insertCell(1).innerHTML = `<span class="font-medium text-gray-700">${t.description}</span>`;
        row.insertCell(2).innerHTML = `<span class="bg-gray-100 text-gray-600 px-2 py-0.5 rounded text-xs font-semibold">${t.category}</span>`;
        row.insertCell(3).innerHTML = isReceita
            ? `<span class="bg-green-100 text-green-800 px-2 py-0.5 rounded text-xs font-bold">Receita</span>`
            : `<span class="bg-red-100 text-red-800 px-2 py-0.5 rounded text-xs font-bold">Despesa</span>`;

        // Valor da Transação
        const valueCell = row.insertCell(4);
        valueCell.textContent = formatCurrency(t.value);
        valueCell.classList.add('text-right', 'font-bold', valueClass);

        // SALDO DO DIA (Coluna 5)
        const saldoCell = row.insertCell(5);
        if (mostrarSaldo) {
            saldoCell.textContent = formatCurrency(saldoAcumulado);
            saldoCell.classList.add('text-right', 'font-bold');
            // Azul para positivo, Laranja para negativo
            saldoCell.classList.add(saldoAcumulado >= 0 ? 'text-blue-600' : 'text-orange-600');
        } else {
            saldoCell.textContent = '—';
            saldoCell.classList.add('text-right', 'text-gray-400');
        }

        row.insertCell(6).textContent = recurrentIcon;

        // Ações
        const actionsCell = row.insertCell(7);
        actionsCell.classList.add('text-center');

        const editBtn = document.createElement('button');
        editBtn.className = 'text-blue-600 hover:text-blue-800 font-semibold mr-3';
        editBtn.textContent = 'Editar';
        editBtn.onclick = () => openEditModal(t);

        actionsCell.appendChild(editBtn);
    });
}


// --- FUNÇÕES DE EDIÇÃO E EXCLUSÃO (MODAL) ---

/**
 * Abre o modal de edição e preenche os campos com os dados da transação.
 */
function openEditModal(transaction) {
    const modal = document.getElementById('editModal');

    // Preenche os campos do formulário
    document.getElementById('edit-id').value = transaction._id;
    document.getElementById('edit-description').value = transaction.description;
    document.getElementById('edit-value').value = transaction.value;
    document.getElementById('edit-type').value = transaction.type;
    document.getElementById('edit-category').value = transaction.category;
    document.getElementById('edit-isRecurrent').checked = transaction.isRecurrent;

    // A data do MongoDB é ISO string. Precisa ser convertida para AAAA-MM-DD
    document.getElementById('edit-date').value = formatDateForInput(transaction.date);

    // Configura o botão de exclusão
    document.getElementById('delete-btn').onclick = () => handleDelete(transaction._id, transaction.description);

    // Exibe o modal
    modal.classList.remove('hidden');
}

/**
 * Fecha o modal de edição.
 */
function closeEditModal() {
    document.getElementById('editModal').classList.add('hidden');
    document.getElementById('editForm').reset();
}

/**
 * Submete a edição para a rota PUT.
 */
async function submitEdit(event) {
    event.preventDefault();
    const form = event.target;
    const id = form.id.value;

    const data = {
        description: form.description.value,
        value: form.value.value,
        date: form.date.value,
        type: form.type.value,
        category: form.category.value,
        isRecurrent: form.isRecurrent.checked,
    };

    try {
        const response = await fetch(`${TRANSACTION_API_URL}/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });

        const result = await response.json();

        if (response.ok) {
            showNotification(`✅ Edição Salva. ${result.message}`);
            closeEditModal();
            loadCurrentMonthData(); // Recarrega os dados
        } else {
            showNotification(`❌ Erro ao salvar edição: ${result.error || 'Falha desconhecida.'}`, true);
        }
    } catch (error) {
        console.error('Erro ao enviar edição:', error);
        showNotification('❌ Erro de conexão ao servidor ao editar.', true);
    }
}

/**
 * Lógica para exclusão de transação.
 */
async function handleDelete(id, description) {
    const confirmation = prompt(`⚠️ Para EXCLUIR permanentemente a transação "${description}", digite 'EXCLUIR' abaixo:`);

    if (confirmation !== 'EXCLUIR') {
        showNotification("A exclusão foi cancelada.", true);
        return;
    }

    try {
        const response = await fetch(`${TRANSACTION_API_URL}/${id}`, {
            method: 'DELETE'
        });

        const result = await response.json();

        if (response.ok) {
            closeEditModal();
            showNotification(`✅ Transação excluída. ${result.deletedFutureCount} réplicas futuras foram removidas.`);
            loadCurrentMonthData(); // Recarrega os dados
        } else {
            showNotification(`❌ Erro ao excluir: ${result.error || 'Falha desconhecida.'}`, true);
        }
    } catch (error) {
        console.error('Erro ao enviar exclusão:', error);
        showNotification('❌ Erro de conexão ao servidor ao excluir.', true);
    }
}


// --- FUNÇÕES DE FETCH (Requisições à API) ---

/**
 * Busca e renderiza o detalhamento de despesas para o gráfico.
 */
async function fetchAndRenderBreakdownChart(year, month) {
    const url = `${BREAKDOWN_API_URL}?year=${year}&month=${month}`;

    try {
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`Erro HTTP: ${response.status}`);
        }
        const breakdownData = await response.json();
        renderPieChart(breakdownData);
    } catch (error) {
        console.error('Erro ao carregar o gráfico de detalhamento:', error);
        document.getElementById('chartContainer').innerHTML =
            '<p class="text-center text-red-500 py-4">Erro ao carregar o gráfico.</p>';
    }
}


/**
 * Busca e renderiza o resumo mensal (Totais e Saldo).
 */
async function fetchMonthlySummary(year, month) {
    const url = `${SUMMARY_API_URL}?year=${year}&month=${month}`;

    try {
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`Erro HTTP: ${response.status}`);
        }
        const data = await response.json();
        renderSummary(data.data, data.saldo);
    } catch (error) {
        console.error('Erro ao carregar o resumo mensal:', error);
        document.getElementById('summary-container').innerHTML =
            '<p class="text-red-500 p-4">Não foi possível conectar à API ou carregar dados.</p>';
    }
}

/**
 * Busca e renderiza a lista detalhada de transações.
 */
async function fetchAndRenderTransactionList(year, month) {
    const url = `${MONTHLY_LIST_API_URL}?year=${year}&month=${month}`;
    const tbody = document.querySelector('#transaction-list-table tbody');
    tbody.innerHTML = '<tr><td colspan="7" class="text-center text-gray-500 py-4">Carregando extrato...</td></tr>'; // 7 colunas

    try {
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`Erro HTTP: ${response.status}`);
        }
        const data = await response.json();
        ultimasTransacoesGeral = data.transactions;
        aplicarFiltroTransacoesGeral();
    } catch (error) {
        console.error('Erro ao carregar lista de transações:', error);
        tbody.innerHTML = `<tr><td colspan="7" class="text-center text-red-500 py-4">Erro ao buscar dados: ${error.message}</td></tr>`;
    }
}

/**
 * Manipula a submissão do formulário.
 */
function handleFormSubmit(event) {
    event.preventDefault();

    const form = event.target;

    const formData = {
        description: form.description.value,
        value: parseFloat(form.value.value),
        date: form.date.value,
        type: form.type.value,
        category: form.category.value,
        isRecurrent: form.isRecurrent.checked,
    };

    submitTransaction(formData, form);
}

async function submitTransaction(data, form) {
    try {
        const response = await fetch(TRANSACTION_API_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
        });

        const result = await response.json();

        if (response.ok) {
            showNotification(`✅ Transação Salva: ${data.description}`);
            form.reset();

            // Atualiza a visualização para o mês da transação inserida
            currentDisplayDate = new Date(data.date);
            currentDisplayDate.setDate(1); // Garante que é o primeiro dia
            loadCurrentMonthData();
        } else {
            showNotification(`❌ Falha ao Salvar: ${result.error || 'Erro desconhecido.'}`, true);
        }
    } catch (error) {
        showNotification('❌ Erro de conexão ao servidor ao salvar.', true);
        console.error('Erro de submissão:', error);
    }
}

/**
 * Lógica para limpar o banco de dados (substituindo o 'confirm' nativo).
 */
async function cleanDatabase() {
    const userWantsToProceed = prompt("⚠️ Para DELETAR PERMANENTEMENTE TODAS as suas transações, digite 'DELETAR' abaixo:");

    if (userWantsToProceed !== 'DELETAR') {
        showNotification("A limpeza do banco foi cancelada.", true);
        return;
    }

    const button = document.getElementById('reset-data-btn');
    button.textContent = 'Limpando...';
    button.disabled = true;

    try {
        const response = await fetch(CLEAN_API_URL, {
            method: 'DELETE',
        });

        const result = await response.json();

        if (response.ok) {
            showNotification(`✅ Sucesso: ${result.message} (${result.deletedCount} documentos deletados).`);
            // Recarrega o painel para mostrar a tela limpa
            loadCurrentMonthData();
        } else {
            throw new Error(result.error || 'Erro desconhecido ao limpar.');
        }

    } catch (error) {
        showNotification(`❌ Falha na Limpeza do DB: ${error.message}`, true);
        console.error('Erro de limpeza:', error);
    } finally {
        button.textContent = '⚠️ Limpar TODO o Banco de Dados';
        button.disabled = false;
    }
}


// --- LÓGICA DE NAVEGAÇÃO E CARREGAMENTO GERAL ---

/**
 * Carrega e renderiza o resumo e a lista de transações para o mês/ano atual.
 */
function loadCurrentMonthData() {
    const year = currentDisplayDate.getFullYear();
    const month = currentDisplayDate.getMonth() + 1; // getMonth é zero-based

    // Trocar de mês limpa o filtro de categoria (senão fica confuso continuar filtrado sem saber)
    filtroCategoriaGeral = null;

    // 1. Atualiza o display
    updateMonthDisplay(year, month);

    // 2. Carrega os dados de Resumo e Saldo (inclui replicação no server.mjs)
    fetchMonthlySummary(year, month);

    // 3. Carrega o Extrato Detalhado
    fetchAndRenderTransactionList(year, month);

    // 4. Carrega os dados para o Gráfico de Pizza
    fetchAndRenderBreakdownChart(year, month);
}

/**
 * Altera o mês atual de exibição e recarrega os dados.
 */
function changeMonth(delta) {
    currentDisplayDate.setMonth(currentDisplayDate.getMonth() + delta);
    loadCurrentMonthData();
}

function toggleFormVisibility() {
    const content = document.getElementById('transaction-form-content');
    const icon = document.getElementById('toggle-icon');

    // Alterna a classe 'hidden' para esconder/mostrar (Melhor que style.display)
    content.classList.toggle('hidden');

    if (content.classList.contains('hidden')) {
        icon.textContent = '▼'; // Ícone para 'Abrir'
    } else {
        icon.textContent = '▲'; // Ícone para 'Fechar'
    }
}


// Cobre o caso do iOS restaurar a página do cache (voltar/reabrir o app) já rolada pra baixo.
window.addEventListener('pageshow', () => {
    window.scrollTo(0, 0);
});

// --- INICIALIZAÇÃO ---
document.addEventListener('DOMContentLoaded', () => {
    // Garante que a página sempre começa rolada pro topo (menu Geral/Individual visível),
    // mesmo se o navegador tentar restaurar uma posição de scroll antiga.
    window.scrollTo(0, 0);
    switchTab('main');
    // A aba "Consórcio" foi removida da interface — não faz mais sentido buscar essa lista
    // (loadConsorciosList) em todo carregamento do app; isso só gerava tráfego à toa.
    // Garante que a data de exibição começa no dia 1
    currentDisplayDate.setDate(1);

    // Configura listeners para navegação
    document.getElementById('prev-month').addEventListener('click', () => changeMonth(-1));
    document.getElementById('next-month').addEventListener('click', () => changeMonth(1));

    // Configura o listener para o formulário de nova transação
    document.getElementById('transaction-form').addEventListener('submit', handleFormSubmit);

    // Configura listener para o botão de limpeza
    // document.getElementById('reset-data-btn').addEventListener('click', cleanDatabase);

    // Listener para o Toggle do Formulário
    document.getElementById('form-toggle-header').addEventListener('click', toggleFormVisibility);

    // Listener para o modal de edição
    document.getElementById('editForm').addEventListener('submit', submitEdit);
    document.getElementById('close-modal-btn').addEventListener('click', closeEditModal);

    // Preenche a data inicial do formulário
    const today = new Date();
    document.getElementById('transaction-date').value =
        `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

    // Carrega os dados
    loadCurrentMonthData();
});

// Lógica para detectar atualização do PWA
let newWorker;

if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/service-worker.js').then(reg => {
        reg.addEventListener('updatefound', () => {
            newWorker = reg.installing;
            newWorker.addEventListener('statechange', () => {
                if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                    // Se o worker foi instalado e já existe um antigo controlando a página
                    showUpdateNotification();
                }
            });
        });
    });
}

function showUpdateNotification() {
    // Criar um elemento visual de aviso (usando o sistema de notificação que você já tem ou um novo)
    const updateDiv = document.createElement('div');
    updateDiv.className = "fixed bottom-4 left-4 right-4 bg-blue-600 text-white p-4 rounded-xl shadow-2xl z-[100] flex justify-between items-center animate-bounce";
    updateDiv.innerHTML = `
        <span class="text-sm font-bold">✨ Nova versão disponível!</span>
        <button onclick="window.location.reload()" class="bg-white text-blue-600 px-3 py-1 rounded-lg text-xs font-black uppercase">Atualizar</button>
    `;
    document.body.appendChild(updateDiv);
}