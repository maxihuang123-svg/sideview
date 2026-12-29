import React from "react";
import ReactDOM from "react-dom/client";
import { MotionConfig } from "motion/react";
import { App } from "./App";
import "./styles/base.css";
import "./styles/story.css";
import "./styles/views.css";
import "./styles/settings.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <MotionConfig reducedMotion="user"><App /></MotionConfig>
  </React.StrictMode>
);
