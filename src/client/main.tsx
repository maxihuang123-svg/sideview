import React from "react";
import ReactDOM from "react-dom/client";
import { MotionConfig } from "motion/react";
import { App } from "./App";
import "./styles.css";
import "./extensions.css";
import "./privacy.css";
import "./demo.css";
import "./overview.css";
import "./activity.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <MotionConfig reducedMotion="user"><App /></MotionConfig>
  </React.StrictMode>
);
