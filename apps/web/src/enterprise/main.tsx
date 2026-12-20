import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MANAGED } from "../lib/managed";
import { Enterprise } from "./Enterprise";
import "./theme.css";
import "../styles/workspace.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing workspace root");
root.dataset.profile = MANAGED ? "sealed-managed-v1" : "pilot";
document.title = "Sealed Enterprise";
createRoot(root).render(<StrictMode><Enterprise /></StrictMode>);
