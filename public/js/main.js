/**
 * Front-end entry point. Step 1 only checks that the server answers;
 * the tree, import wizard and map are added in later steps.
 */

const status_element = document.getElementById("status");

try {
    const response = await fetch("/api/health");
    const health = await response.json();
    status_element.textContent = `Serveur OK (schéma v${health.schemaVersion}).`;
} catch (error) {
    status_element.textContent = "Le serveur ne répond pas : relancez « npm start ».";
}
